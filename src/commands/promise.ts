/**
 * `sheal promise`: promises recorded when they are made (ADR 0007).
 * list, add, done, drop, supersede; `hook` runs a hook by hand; `hooks`
 * prints the settings that install them for an agent tool.
 */

import { basename } from "node:path";
import { redactSecrets } from "../asks/redact.js";
import { commitClosures } from "../promises/evidence.js";
import { foldPromises } from "../promises/fold.js";
import { findRepo } from "../promises/git.js";
import { runHook } from "../promises/hook.js";
import { promiseId } from "../promises/recorder.js";
import { appendEvents, findPromise, promisesPath, readEvents } from "../promises/store.js";
import { clip } from "../promises/detect.js";
import type { AddEvent, PromiseItem, PromiseState } from "../promises/types.js";

function fail(msg: string): void {
  console.error(msg);
  process.exitCode = 1;
}

/** The state, with commits that name an open promise's id recorded as its closing evidence. */
export function loadPromiseState(opts: { git?: boolean; path?: string } = {}): PromiseState {
  const path = opts.path ?? promisesPath();
  const events = readEvents(path);
  let state = foldPromises(events);
  if (opts.git !== false) {
    const closures = commitClosures(state);
    if (closures.length > 0) {
      appendEvents(closures, path);
      state = foldPromises([...events, ...closures]);
    }
  }
  return state;
}

function normalize(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]/g, "");
}

export function matchesProject(it: PromiseItem, filter: string | undefined): boolean {
  if (!filter) return true;
  const f = normalize(filter);
  return [it.repo, it.cwd].some((c) => !!c && normalize(c).includes(f));
}

function age(iso: string, now: Date): string {
  const h = Math.max(0, (now.getTime() - Date.parse(iso)) / 3_600_000);
  return h < 1 ? `${Math.round(h * 60)}m` : h < 48 ? `${Math.round(h)}h` : `${Math.round(h / 24)}d`;
}

function project(it: PromiseItem): string {
  return basename(it.repo ?? it.cwd ?? "") || "-";
}

function line(it: PromiseItem, now: Date): string[] {
  const who = it.by === "me" ? "you" : "agent";
  const head =
    it.status === "open"
      ? `- **${it.id}** · open ${age(it.at, now)} · ${it.kind} · ${who} · ${it.agent} · ${project(it)}`
      : `- ${it.id} · ${it.status} ${it.closedAt ? `${age(it.closedAt, now)} ago` : ""} · ${it.kind} · ${who} · ${project(it)}`;
  const out = [head + (it.session ? ` · session \`${it.session.slice(0, 8)}\`` : "") + (it.waitsOn ? " · waits on you" : "")];
  out.push(`  ${redactSecrets(clip(it.text, 280))}`);
  if (it.status !== "open" && it.evidence) out.push(`  ${it.closedBy ?? ""}: ${redactSecrets(clip(it.evidence, 200))}`);
  return out;
}

export interface PromiseListOptions {
  all?: boolean;
  project?: string;
  format: string;
  git?: boolean;
}

export function runPromiseList(opts: PromiseListOptions): void {
  const format = opts.format === "md" ? "markdown" : opts.format;
  if (format !== "markdown" && format !== "json") return fail(`Invalid value for --format: "${opts.format}" (markdown or json)`);
  const now = new Date();
  const state = loadPromiseState({ git: opts.git });
  const items = state.items
    .filter((i) => matchesProject(i, opts.project))
    .filter((i) => opts.all || i.status === "open")
    .sort((a, b) => Number(b.status === "open") - Number(a.status === "open") || a.at.localeCompare(b.at));

  if (format === "json") {
    const counts: Record<string, number> = { open: 0, done: 0, dropped: 0, superseded: 0 };
    for (const i of state.items.filter((x) => matchesProject(x, opts.project))) counts[i.status]++;
    const promises = items.map((i) => ({ ...i, text: redactSecrets(i.text), evidence: i.evidence ? redactSecrets(i.evidence) : undefined }));
    console.log(JSON.stringify({ generatedAt: now.toISOString(), store: promisesPath(), counts, promises }, null, 2));
    return;
  }

  const open = items.filter((i) => i.status === "open");
  const lines = [`# Promises`, "", `${open.length} open${opts.project ? ` in projects matching "${opts.project}"` : ""}, oldest first.`, ""];
  for (const it of open) lines.push(...line(it, now));
  if (open.length === 0) lines.push("None.");
  if (opts.all) {
    const closed = items.filter((i) => i.status !== "open");
    lines.push("", `## Closed (${closed.length})`, "");
    for (const it of closed) lines.push(...line(it, now));
  }
  lines.push("", "Close one: `sheal promise done <id> --evidence <commit|file|link>`. Drop one: `sheal promise drop <id>`.", "");
  console.log(lines.join("\n"));
}

export interface PromiseAddOptions {
  text: string;
  by?: string;
  waitsOn?: string;
}

export function runPromiseAdd(opts: PromiseAddOptions): void {
  const text = redactSecrets(clip(opts.text));
  if (!text) return fail("Say what the promise is: sheal promise add \"<text>\"");
  const by = opts.by === "agent" ? "agent" : opts.by && opts.by !== "me" ? null : "me";
  if (!by) return fail(`Invalid value for --by: "${opts.by}" (me or agent)`);
  const at = new Date().toISOString();
  const cwd = process.cwd();
  const repo = findRepo(cwd);
  const e: AddEvent = {
    v: 1,
    op: "add",
    id: promiseId("cli", cwd, at, text),
    at,
    kind: by === "agent" ? "promise" : "later",
    by,
    text,
    agent: "cli",
    cwd,
    via: "cli",
  };
  if (repo) e.repo = repo;
  if (opts.waitsOn === "me") e.waitsOn = "me";
  appendEvents([e]);
  console.log(`Recorded ${e.id}. Close it with: sheal promise done ${e.id} --evidence <commit|file|link>`);
}

export function runPromiseClose(op: "done" | "drop" | "supersede", id: string, opts: { evidence?: string; note?: string; by?: string; as?: string }): void {
  const state = foldPromises(readEvents());
  const { item, error } = findPromise(state, id);
  if (!item) return fail(error!);
  const by = opts.as === "agent" ? "agent" : "me";
  const at = new Date().toISOString();
  if (op === "supersede") {
    if (!opts.by) return fail("Say what replaces it: --by <id>");
    const next = findPromise(state, opts.by);
    if (!next.item) return fail(next.error!);
    appendEvents([{ v: 1, op, id: item.id, at, by, supersededBy: next.item.id, note: opts.note }]);
    console.log(`${item.id} superseded by ${next.item.id}.`);
    return;
  }
  appendEvents([{ v: 1, op, id: item.id, at, by, evidence: opts.evidence, note: opts.note }]);
  console.log(`${item.id} ${op === "done" ? "done" : "dropped"}.`);
}

async function readAllStdin(): Promise<string> {
  if (process.stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf-8");
}

/** The same as sheal-promise-hook, through the full CLI (slower to start). */
export async function runPromiseHook(agent: string, event: string, args: string[]): Promise<void> {
  try {
    const stdin = agent === "codex" && event === "notify" ? "" : await readAllStdin();
    const { stdout } = runHook(agent, event, { stdin, args });
    if (stdout) process.stdout.write(stdout);
  } catch {
    if (agent === "gemini") process.stdout.write("{}\n");
  }
  process.exitCode = 0;
}

const HOOK = "sheal-promise-hook";

export function hookSettings(agent: string): string | null {
  const cmd = (event: string, orElse = "true") => `${HOOK} ${agent} ${event} 2>/dev/null || ${orElse}`;
  if (agent === "claude") {
    const entry = (event: string) => [{ hooks: [{ type: "command", command: cmd(event), timeout: 5 }] }];
    return JSON.stringify({ hooks: { UserPromptSubmit: entry("prompt"), Stop: entry("stop") } }, null, 2);
  }
  if (agent === "codex") {
    return [
      "# ~/.codex/config.toml (then review and trust the hooks with /hooks)",
      "[[hooks.UserPromptSubmit]]",
      "[[hooks.UserPromptSubmit.hooks]]",
      'type = "command"',
      `command = "${cmd("prompt")}"`,
      "",
      "[[hooks.Stop]]",
      "[[hooks.Stop.hooks]]",
      'type = "command"',
      `command = "${cmd("stop")}"`,
      "",
      "# Codex without hooks: the legacy notify program instead (one per config)",
      `# notify = ["${HOOK}", "codex", "notify"]`,
    ].join("\n");
  }
  if (agent === "gemini") {
    const entry = (event: string) => [
      { matcher: "*", hooks: [{ name: "sheal-promises", type: "command", command: cmd(event, "echo '{}'"), timeout: 5000 }] },
    ];
    return JSON.stringify({ hooks: { BeforeAgent: entry("prompt"), AfterAgent: entry("stop") } }, null, 2);
  }
  return null;
}

export function runPromiseHooks(agent: string): void {
  const s = hookSettings(agent);
  if (!s) return fail(`Unknown agent "${agent}" (claude, codex or gemini)`);
  console.log(s);
}
