/**
 * Check the world, not the chat. When an ask names something concrete, look
 * at it: a GitHub issue or PR (through `gh api`, read-only), a commit in the
 * project's git log, a file, a board thread. Each check records what it saw.
 */

import { spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type { Ask } from "./loader.js";
import type { Closure } from "./closure.js";

export interface ExecResult {
  ok: boolean;
  stdout: string;
  /** The command is not installed. */
  missing?: boolean;
}

export type Exec = (cmd: string, args: string[], opts?: { cwd?: string; env?: Record<string, string>; timeoutMs?: number }) => ExecResult;

export interface WorldCheck {
  kind: "gh" | "git" | "file" | "board";
  target: string;
  result: "closed" | "open" | "skipped" | "unknown";
  evidence: string;
}

export interface WorldOptions {
  exec?: Exec;
  github?: boolean;
  git?: boolean;
  files?: boolean;
  /** Board checks run only when set. `dir` holds `.board/board`; without it, look up from the ask's cwd. */
  board?: { dir?: string } | false;
  /** At most this many GitHub items per run. */
  maxGithub?: number;
}

export interface WorldResult {
  closure?: Closure;
  checks: WorldCheck[];
}

/** Shared across the asks of one run, so each item is fetched once. */
export class WorldCache {
  login?: string | null;
  ghMissing = false;
  github = new Map<string, ExecResult>();
  githubCount = 0;
  gitTop = new Map<string, string | null>();
  gitLog = new Map<string, Commit[]>();
  board = new Map<string, ExecResult>();
  boardDir = new Map<string, string | null>();
}

export const defaultExec: Exec = (cmd, args, opts = {}) => {
  const r = spawnSync(cmd, args, {
    cwd: opts.cwd,
    env: { ...process.env, ...opts.env },
    encoding: "utf-8",
    timeout: opts.timeoutMs ?? 15_000,
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 16 * 1024 * 1024,
  });
  const missing = (r.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
  return { ok: !r.error && r.status === 0, stdout: r.stdout ?? "", missing };
};

// ── what the ask names ───────────────────────────────────────────────

const GH_URL = /github\.com\/([\w.-]+)\/([\w.-]+)\/(?:pull|issues)\/(\d+)/gi;
const GH_SHORT = /(?<![\w/.-])([A-Za-z0-9][\w.-]*)\/([\w.-]+)#(\d+)\b/g;
const BARE = /(?<![\w/#])#(\d{2,6})\b/g;
const BOARD_ID = /\bt-[a-z0-9]{6}\b/g;
const URL = /\bhttps?:\/\/\S+/g;
const PATH =
  /(?<![\w.:/-])(?:~\/|\.{1,2}\/|\/)?(?:[\w.-]+\/)*[\w.-]*\w\.(?:mdx?|tsx?|jsx?|mjs|cjs|json|jsonl|py|sh|ya?ml|toml|html|css|txt|csv|pdf|png|svg|ipynb)\b/g;

export interface Artifacts {
  github: Array<{ repo: string; number: number }>;
  board: string[];
  /** Every file path named in the ask or the reply. */
  files: string[];
  /** Files named in her ask itself: the ones whose change can close it. */
  askFiles: string[];
}

function uniq<T>(xs: T[], key: (x: T) => string = String): T[] {
  const seen = new Set<string>();
  return xs.filter((x) => (seen.has(key(x)) ? false : (seen.add(key(x)), true)));
}

function paths(text: string): string[] {
  return [...text.replace(URL, " ").matchAll(PATH)].map((m) => m[0]);
}

export function worldArtifacts(ask: Pick<Ask, "text" | "followUps" | "evidence">): Artifacts {
  const own = [ask.text, ...ask.followUps].join("\n");
  const reply = (ask.evidence ?? "").trim().slice(-700);
  const all = `${own}\n${reply}`;

  const github: Array<{ repo: string; number: number }> = [];
  for (const m of all.matchAll(GH_URL)) github.push({ repo: `${m[1]}/${m[2]}`.toLowerCase(), number: Number(m[3]) });
  for (const m of all.matchAll(GH_SHORT)) github.push({ repo: `${m[1]}/${m[2]}`.toLowerCase(), number: Number(m[3]) });
  // A bare #123 belongs to a repo only when exactly one repo is named alongside it,
  // as a GitHub link or owner/repo#N. Free text like "Windows/Linux" is not a repo.
  const repos = uniq(github.map((g) => g.repo));
  if (repos.length === 1) {
    for (const m of all.matchAll(BARE)) github.push({ repo: repos[0], number: Number(m[1]) });
  }

  return {
    github: uniq(github, (g) => `${g.repo}#${g.number}`),
    board: uniq([...`${own}\n${ask.evidence ?? ""}`.matchAll(BOARD_ID)].map((m) => m[0])),
    files: uniq([...paths(own), ...paths(reply)]),
    askFiles: uniq(paths(own)),
  };
}

// ── checks ───────────────────────────────────────────────────────────

function after(ts: string | null | undefined, askTs: string): boolean {
  return !!ts && Date.parse(ts) > Date.parse(askTs);
}

function parseJson<T>(s: string): T | undefined {
  try {
    return JSON.parse(s) as T;
  } catch {
    return undefined;
  }
}

interface GhIssue {
  state?: string;
  closed_at?: string | null;
  pull_request?: { merged_at?: string | null };
}

interface GhComment {
  user?: { login?: string };
  created_at?: string;
}

function checkGithub(ask: Ask, item: { repo: string; number: number }, exec: Exec, cache: WorldCache, max: number): WorldCheck {
  const target = `${item.repo}#${item.number}`;
  if (cache.ghMissing) return { kind: "gh", target, result: "skipped", evidence: "gh is not installed" };
  if (cache.login === undefined) {
    const me = exec("gh", ["api", "user"]);
    if (me.missing) {
      cache.ghMissing = true;
      return { kind: "gh", target, result: "skipped", evidence: "gh is not installed" };
    }
    cache.login = (me.ok && parseJson<{ login?: string }>(me.stdout)?.login) || null;
  }
  if (!cache.login) return { kind: "gh", target, result: "skipped", evidence: "gh is not signed in" };

  const key = `${target}@${ask.timestamp}`;
  if (!cache.github.has(`${target}:issue`)) {
    if (cache.githubCount >= max) return { kind: "gh", target, result: "skipped", evidence: `over the limit of ${max} GitHub items per run` };
    cache.githubCount++;
    cache.github.set(`${target}:issue`, exec("gh", ["api", `repos/${item.repo}/issues/${item.number}`]));
  }
  const issueRes = cache.github.get(`${target}:issue`)!;
  const issue = issueRes.ok ? parseJson<GhIssue>(issueRes.stdout) : undefined;
  if (!issue) return { kind: "gh", target, result: "unknown", evidence: "not found, or no access" };

  if (!cache.github.has(key)) {
    const since = encodeURIComponent(ask.timestamp);
    cache.github.set(key, exec("gh", ["api", `repos/${item.repo}/issues/${item.number}/comments?since=${since}&per_page=100`]));
  }
  const commentsRes = cache.github.get(key)!;
  const comments = (commentsRes.ok && parseJson<GhComment[]>(commentsRes.stdout)) || [];
  const mine = comments.find((c) => c.user?.login === cache.login && after(c.created_at, ask.timestamp));
  if (mine) return { kind: "gh", target, result: "closed", evidence: `comment by ${cache.login} on ${target} at ${mine.created_at!.slice(0, 16)}` };
  const merged = issue.pull_request?.merged_at;
  if (after(merged, ask.timestamp)) return { kind: "gh", target, result: "closed", evidence: `${target} merged at ${merged!.slice(0, 16)}` };
  if (after(issue.closed_at, ask.timestamp)) return { kind: "gh", target, result: "closed", evidence: `${target} closed at ${issue.closed_at!.slice(0, 16)}` };
  return {
    kind: "gh",
    target,
    result: "open",
    evidence: `${target} is ${merged ? "merged" : issue.state ?? "open"}${merged || issue.state === "closed" ? " since before the ask" : ""}; no comment by ${cache.login} since the ask`,
  };
}

interface Commit {
  sha: string;
  date: string;
  subject: string;
  files: string[];
}

function expandHome(p: string): string {
  return p.startsWith("~/") ? join(homedir(), p.slice(2)) : p;
}

function gitTop(cwd: string, exec: Exec, cache: WorldCache): string | null {
  if (!cache.gitTop.has(cwd)) {
    const r = exec("git", ["-C", cwd, "rev-parse", "--show-toplevel"]);
    cache.gitTop.set(cwd, r.ok ? r.stdout.trim() || null : null);
  }
  return cache.gitTop.get(cwd)!;
}

function gitLog(top: string, sinceDay: string, exec: Exec, cache: WorldCache): Commit[] {
  const key = `${top}@${sinceDay}`;
  if (!cache.gitLog.has(key)) {
    const r = exec("git", ["-C", top, "log", "--all", `--since=${sinceDay}`, "--format=%x1e%H%x1f%cI%x1f%s", "--name-only", "-n", "500"]);
    const commits: Commit[] = [];
    if (r.ok) {
      for (const rec of r.stdout.split("\u001e")) {
        if (!rec.trim()) continue;
        const [head, ...rest] = rec.split("\n");
        const [sha, date, subject] = head.split("\u001f");
        if (!sha || !date) continue;
        commits.push({ sha, date, subject: subject ?? "", files: rest.map((f) => f.trim()).filter(Boolean) });
      }
    }
    cache.gitLog.set(key, commits);
  }
  return cache.gitLog.get(key)!;
}

function checkGit(ask: Ask, art: Artifacts, exec: Exec, cache: WorldCache): WorldCheck | undefined {
  const refs = [...art.board, ...art.github.map((g) => `#${g.number}`)];
  if (art.askFiles.length === 0 && refs.length === 0) return undefined;
  const top = ask.cwd ? gitTop(ask.cwd, exec, cache) : null;
  const target = art.askFiles[0] ?? refs[0];
  if (!top) return { kind: "git", target, result: "skipped", evidence: "not a git repo here" };
  const names = art.askFiles.map((f) => basename(f).toLowerCase());
  // The day as a full timestamp: git reads a bare date as that day at the current time of day.
  const commits = gitLog(top, `${ask.timestamp.slice(0, 10)}T00:00:00Z`, exec, cache).filter((c) => after(c.date, ask.timestamp));
  for (const c of commits) {
    const touched = c.files.find((f) => names.includes(basename(f).toLowerCase()));
    const named = refs.find((r) => new RegExp(`(^|[^\\w])${r.replace(/[#-]/g, "\\$&")}\\b`).test(c.subject));
    if (touched || named) {
      return {
        kind: "git",
        target: touched ?? named!,
        result: "closed",
        evidence: `commit ${c.sha.slice(0, 7)} at ${c.date.slice(0, 16)}: ${c.subject.slice(0, 100)}`,
      };
    }
  }
  return { kind: "git", target, result: "open", evidence: `no commit since the ask touches ${target}` };
}

function checkFiles(ask: Ask, art: Artifacts): WorldCheck | undefined {
  for (const f of art.askFiles) {
    const p = expandHome(f);
    const full = isAbsolute(p) ? p : ask.cwd ? resolve(ask.cwd, p) : undefined;
    if (!full || !existsSync(full)) continue;
    let mtime: number;
    try {
      mtime = statSync(full).mtimeMs;
    } catch {
      continue;
    }
    if (mtime > Date.parse(ask.timestamp)) {
      return { kind: "file", target: f, result: "closed", evidence: `${f} changed at ${new Date(mtime).toISOString().slice(0, 16)}` };
    }
    return { kind: "file", target: f, result: "open", evidence: `${f} has not changed since the ask` };
  }
  return undefined;
}

function findBoardDir(cwd: string, cache: WorldCache): string | null {
  if (!cache.boardDir.has(cwd)) {
    let dir = cwd;
    let found: string | null = null;
    for (let i = 0; i < 6 && dir; i++) {
      if (existsSync(join(dir, ".board", "board"))) {
        found = dir;
        break;
      }
      const up = dirname(dir);
      if (up === dir) break;
      dir = up;
    }
    cache.boardDir.set(cwd, found);
  }
  return cache.boardDir.get(cwd)!;
}

const BOARD_SHOW = 'set -a; if [ -f ./.board/env ]; then . ./.board/env; fi; set +a; exec ./.board/board "$@"';

function checkBoard(ask: Ask, id: string, opts: { dir?: string }, exec: Exec, cache: WorldCache): WorldCheck {
  const dir = opts.dir ?? (ask.cwd ? findBoardDir(ask.cwd, cache) : null);
  if (!dir) return { kind: "board", target: id, result: "skipped", evidence: "no .board/board here" };
  const key = `${dir}:${id}`;
  // The same as `source .board/env && .board/board show <id>`, run in the board's folder. Read-only.
  if (!cache.board.has(key)) cache.board.set(key, exec("bash", ["-c", BOARD_SHOW, "board", "show", id], { cwd: dir }));
  const r = cache.board.get(key)!;
  const status = r.ok ? r.stdout.match(/^\s*status:\s*(\S+)/m)?.[1] : undefined;
  if (!status) return { kind: "board", target: id, result: "unknown", evidence: "board did not answer" };
  if (status === "open") return { kind: "board", target: id, result: "open", evidence: `board ${id} is open` };
  const why = r.stdout.match(/^\s*closed_reason:\s*(.+)$/m)?.[1]?.trim();
  return { kind: "board", target: id, result: "closed", evidence: `board ${id} is ${status}${why ? `: ${why.slice(0, 80)}` : ""}` };
}

export function runWorldChecks(ask: Ask, opts: WorldOptions, cache: WorldCache = new WorldCache()): WorldResult {
  const exec = opts.exec ?? defaultExec;
  const art = worldArtifacts(ask);
  const checks: WorldCheck[] = [];

  if (opts.github !== false) {
    for (const g of art.github) checks.push(checkGithub(ask, g, exec, cache, opts.maxGithub ?? 40));
  }
  if (opts.git !== false) {
    const c = checkGit(ask, art, exec, cache);
    if (c) checks.push(c);
  }
  if (opts.files !== false) {
    const c = checkFiles(ask, art);
    if (c) checks.push(c);
  }
  if (opts.board) {
    for (const id of art.board) checks.push(checkBoard(ask, id, opts.board, exec, cache));
  }

  const hit = checks.find((c) => c.result === "closed");
  return { checks, closure: hit ? { source: hit.kind, evidence: hit.evidence } : undefined };
}
