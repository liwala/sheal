/**
 * Entire.io checkpoints and Amp file changes.
 *
 * Entire keeps checkpoints on an orphan git branch, entire/checkpoints/v1:
 * <id[0:2]>/<id[2:]>/metadata.json (the checkpoint) and 0/{metadata.json,
 * full.jsonl, prompt.txt, content_hash.txt} (the agent session, a Claude Code
 * transcript). The tree is also written to <out>/entire/ so it can be read
 * without git. Commits on main carry an Entire-Checkpoint trailer.
 *
 * Amp keeps no conversation on disk, only ~/.amp/file-changes/T-<id>/<change>.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { devNull } from "node:os";
import { join } from "node:path";
import { claudeRecords } from "./claude.js";
import type { Scenario, SyntheticSession } from "./model.js";
import { absPath, detHex, jsonl, writeText } from "./util.js";

export function writeEntireTree(entireDir: string, scenario: Scenario, s: SyntheticSession): string[] {
  const id = s.id;
  const base = join(entireDir, id.slice(0, 2), id.slice(2));
  const rel = `/${id.slice(0, 2)}/${id.slice(2)}/0`;
  const files = [
    ...new Set(
      s.turns.flatMap((t) =>
        t.kind === "tool" && (t.call.tool === "edit" || t.call.tool === "write") ? [t.call.file] : [],
      ),
    ),
  ].sort();
  const transcript = jsonl(
    claudeRecords(s, { project: scenario.project, sessionId: s.innerSessionId ?? id, sidechain: false }),
  );
  const prompts = s.turns.flatMap((t) => (t.kind === "user" ? [t.text] : []));
  const usage = {
    input_tokens: 420,
    cache_creation_tokens: 2100,
    cache_read_tokens: 61000,
    output_tokens: 1800,
    api_call_count: 9,
  };

  const root = {
    cli_version: "0.4.0",
    checkpoint_id: id,
    strategy: "manual-commit",
    branch: "main",
    checkpoints_count: 1,
    files_touched: files,
    sessions: [
      {
        metadata: `${rel}/metadata.json`,
        transcript: `${rel}/full.jsonl`,
        content_hash: `${rel}/content_hash.txt`,
        prompt: `${rel}/prompt.txt`,
      },
    ],
    token_usage: usage,
  };
  const session = {
    cli_version: "0.4.0",
    checkpoint_id: id,
    session_id: s.innerSessionId ?? id,
    strategy: "manual-commit",
    created_at: s.startedAt,
    branch: "main",
    checkpoints_count: 1,
    files_touched: files,
    agent: "Claude Code",
    model: "claude-synthetic-eval",
    turn_id: detHex(id, "turn").slice(0, 12),
    is_task: false,
    token_usage: usage,
  };
  const out = [
    [join(base, "metadata.json"), JSON.stringify(root, null, 2) + "\n"],
    [join(base, "0", "metadata.json"), JSON.stringify(session, null, 2) + "\n"],
    [join(base, "0", "full.jsonl"), transcript],
    [join(base, "0", "prompt.txt"), prompts.join("\n\n---\n\n") + "\n"],
    [join(base, "0", "content_hash.txt"), `sha256:${createHash("sha256").update(transcript).digest("hex")}\n`],
  ] as const;
  for (const [path, text] of out) writeText(path, text);
  return out.map(([path]) => path);
}

/**
 * Build <out>/repo: a git repo with one commit per Entire session on main
 * (with an Entire-Checkpoint trailer) and the checkpoint tree on the orphan
 * entire/checkpoints/v1 branch. Git dates come from the scenario, so the
 * commit ids are reproducible too.
 */
export function buildEntireRepo(
  repoDir: string,
  entireDir: string,
  scenario: Scenario,
  entire: SyntheticSession[],
): void {
  rmSync(repoDir, { recursive: true, force: true });
  mkdirSync(repoDir, { recursive: true });
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: devNull,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "sheal-eval",
    GIT_AUTHOR_EMAIL: "eval@example.invalid",
    GIT_COMMITTER_NAME: "sheal-eval",
    GIT_COMMITTER_EMAIL: "eval@example.invalid",
  };
  const git = (args: string[], extra: Record<string, string> = {}, input?: string) =>
    execFileSync("git", ["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], {
      cwd: repoDir,
      env: { ...env, ...extra },
      input,
      encoding: "utf-8",
      stdio: ["pipe", "pipe", "pipe"],
    }).trim();

  git(["init", "-q", "-b", "main"]);
  const first = entire[0]?.startedAt ?? scenario.now;
  writeText(
    join(repoDir, "README.md"),
    `# ${scenario.projectName}\n\nA synthetic project used by sheal's evals. Nothing here is real.\n`,
  );
  git(["add", "-A"]);
  git(["commit", "-q", "-m", "Initial commit"], { GIT_AUTHOR_DATE: first, GIT_COMMITTER_DATE: first });

  for (const s of entire) {
    const edits = s.turns.flatMap((t) => (t.kind === "tool" && t.call.tool === "edit" ? [t.call] : []));
    for (const e of edits) {
      writeText(join(repoDir, e.file), `${e.new}\n`);
    }
    const commit = s.turns.find(
      (t) => t.kind === "tool" && t.call.tool === "bash" && t.call.command.startsWith("git commit"),
    );
    const subject =
      commit && commit.kind === "tool" && commit.call.tool === "bash"
        ? (commit.call.command.match(/-a?m "([^"]+)"/)?.[1] ?? "Checkpoint")
        : "Checkpoint";
    const at = commit?.at ?? s.startedAt;
    git(["add", "-A"]);
    git(["commit", "-q", "-m", `${subject}\n\nEntire-Checkpoint: ${s.id}`], {
      GIT_AUTHOR_DATE: at,
      GIT_COMMITTER_DATE: at,
    });
  }

  const index = join(repoDir, ".git", "entire-index");
  const idx = { GIT_INDEX_FILE: index };
  git(["--work-tree", entireDir, "add", "-A", "."], idx);
  const tree = git(["write-tree"], idx);
  const last = entire[entire.length - 1]?.startedAt ?? scenario.now;
  const commit = git(["commit-tree", tree, "-m", "Checkpoints"], { GIT_AUTHOR_DATE: last, GIT_COMMITTER_DATE: last });
  git(["update-ref", "refs/heads/entire/checkpoints/v1", commit]);
  rmSync(index, { force: true });
}

export function writeAmpThread(home: string, scenario: Scenario, s: SyntheticSession): string[] {
  const dir = join(home, ".amp", "file-changes", s.id);
  return (s.ampChanges ?? []).map((c, i) => {
    const id = `toolu_${detHex(s.id, "change", i).slice(0, 24)}`;
    const path = join(dir, `${id}.${i}`);
    writeText(
      path,
      JSON.stringify({
        id,
        uri: `file://${absPath(scenario.project, c.file)}`,
        before: "",
        after: "",
        diff: c.diff,
        isNewFile: c.isNewFile,
        reverted: c.reverted,
        timestamp: Date.parse(c.at),
      }) + "\n",
      c.at,
    );
    return path;
  });
}
