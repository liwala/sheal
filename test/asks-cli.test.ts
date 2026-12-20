import { describe, it, expect, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";

// End-to-end tests for `sheal asks`, driven through the CLI against a
// synthetic HOME. Every transcript here is invented; none comes from real logs.

const repoRoot = process.cwd();
const tsxLoader = join(repoRoot, "node_modules", "tsx", "dist", "loader.mjs");
const NOW = Date.now();
const DAY = 86_400_000;
const at = (daysAgo: number, minutes = 0) => new Date(NOW - daysAgo * DAY + minutes * 60_000).toISOString();

let tmp: string | undefined;
afterEach(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true });
  tmp = undefined;
});

function runSheal(homeDir: string, args: string[]) {
  return spawnSync(process.execPath, ["--import", tsxLoader, join(repoRoot, "src", "index.ts"), ...args], {
    cwd: homeDir,
    env: { ...process.env, HOME: homeDir, NO_COLOR: "1" },
    encoding: "utf-8",
  });
}

interface Line {
  [key: string]: unknown;
}

function user(sessionId: string, cwd: string, timestamp: string, content: unknown, extra: Line = {}): Line {
  return {
    type: "user",
    uuid: `u-${timestamp}`,
    parentUuid: null,
    timestamp,
    sessionId,
    cwd,
    userType: "external",
    entrypoint: "cli",
    message: { role: "user", content },
    ...extra,
  };
}

function assistant(sessionId: string, cwd: string, timestamp: string, text: string, stop = "end_turn"): Line {
  return {
    type: "assistant",
    uuid: `a-${timestamp}`,
    timestamp,
    sessionId,
    cwd,
    message: { role: "assistant", model: "claude-test", stop_reason: stop, content: [{ type: "text", text }] },
  };
}

function toolUse(sessionId: string, cwd: string, timestamp: string, id: string, name = "Bash", input: unknown = { command: "ls" }): Line {
  return {
    type: "assistant",
    uuid: `t-${timestamp}`,
    timestamp,
    sessionId,
    cwd,
    message: { role: "assistant", model: "claude-test", stop_reason: "tool_use", content: [{ type: "tool_use", id, name, input }] },
  };
}

function writeJsonl(path: string, lines: Line[], mtimeIso?: string) {
  writeFileSync(path, lines.map((l) => JSON.stringify(l)).join("\n") + "\n", "utf-8");
  if (mtimeIso) {
    const t = new Date(mtimeIso);
    utimesSync(path, t, t);
  }
}

/** Build a synthetic HOME with one long-running Claude Code session and one subagent. */
function setupHome(): { home: string; sessionId: string } {
  tmp = mkdtempSync(join(tmpdir(), "sheal-asks-"));
  const home = join(tmp, "home");
  const cwd = "/work/demo-app";
  const slug = "-work-demo-app";
  const sessionId = "11111111-2222-3333-4444-555555555555";
  const projectDir = join(home, ".claude", "projects", slug);
  mkdirSync(join(projectDir, sessionId, "subagents"), { recursive: true });

  const s = sessionId;
  writeJsonl(
    join(projectDir, `${s}.jsonl`),
    [
      // Old ask: the session started 20 days ago.
      user(s, cwd, at(20), "Set up the demo app skeleton"),
      assistant(s, cwd, at(20, 2), "Skeleton is in place and the build passes."),
      // Recent, done.
      user(s, cwd, at(3), "Add a health check endpoint", { origin: { kind: "human" }, promptSource: "typed" }),
      toolUse(s, cwd, at(3, 1), "tool-1"),
      user(s, cwd, at(3, 2), [{ type: "tool_result", tool_use_id: "tool-1", content: "ok" }], { toolUseResult: {} }),
      assistant(s, cwd, at(3, 3), "Added GET /health with a test. All green."),
      // Automation in between.
      user(s, cwd, at(2), "<task-notification>\n<summary>Background command finished</summary>\n</task-notification>", {
        origin: { kind: "task-notification" },
      }),
      assistant(s, cwd, at(2, 1), "The background lint run finished clean."),
      // Recent, waiting on her. Contains a synthetic secret that must be masked.
      user(s, cwd, at(1), `Rotate the deploy key, the old one was ghp_${"Zz9".repeat(12)}`),
      assistant(s, cwd, at(1, 5), "New key is staged in the vault. Want me to revoke the old one now?"),
      // Recent, delegated to a subagent, then she moves on.
      user(s, cwd, at(0.5), "Write a changelog entry for the health check, in the background"),
      toolUse(s, cwd, at(0.5, 1), "toolu_agent_1", "Agent", { description: "Changelog entry", prompt: "Write a changelog entry for GET /health." }),
      assistant(s, cwd, at(0.5, 2), "A background agent is writing it."),
      user(s, cwd, at(0.4, 0), "never mind the changelog, we'll do it at release time"),
      assistant(s, cwd, at(0.4, 1), "Ok, leaving it."),
    ],
    at(0.4, 1),
  );

  writeJsonl(
    join(projectDir, s, "subagents", "agent-abc123.jsonl"),
    [
      user(s, cwd, at(0.5, 1), "Write a changelog entry for GET /health.", { isSidechain: true, agentId: "abc123" }),
      assistant(s, cwd, at(0.5, 3), "Changelog entry written to CHANGELOG.md."),
    ],
    at(0.5, 3),
  );
  writeFileSync(
    join(projectDir, s, "subagents", "agent-abc123.meta.json"),
    JSON.stringify({ agentType: "general-purpose", description: "Changelog entry", toolUseId: "toolu_agent_1", finished: true }),
  );

  // A second project, to check --project.
  const other = join(home, ".claude", "projects", "-work-other-site");
  mkdirSync(other, { recursive: true });
  const o = "99999999-8888-7777-6666-555555555555";
  writeJsonl(join(other, `${o}.jsonl`), [
    user(o, "/work/other-site", at(1), "Fix the broken link in the footer"),
    assistant(o, "/work/other-site", at(1, 1), "Fixed the footer link."),
  ], at(1, 1));

  return { home, sessionId };
}

function asksJson(home: string, args: string[] = []) {
  const res = runSheal(home, ["asks", "--since", "7d", "-f", "json", ...args]);
  expect(res.status, res.stderr).toBe(0);
  return JSON.parse(res.stdout);
}

describe("sheal asks", () => {
  it("filters by each message's own time, so long-running sessions still count", () => {
    const { home, sessionId } = setupHome();
    const report = asksJson(home);
    const texts = report.asks.map((a: { text: string }) => a.text);

    expect(texts).toContain("Add a health check endpoint");
    expect(texts).not.toContain("Set up the demo app skeleton");
    const recent = report.asks.find((a: { text: string }) => a.text === "Add a health check endpoint");
    expect(recent).toMatchObject({ agent: "claude-code", project: "demo-app", cwd: "/work/demo-app", sessionId, asker: "me", status: "done" });
    // Evidence is the last assistant text before her next ask; automation in between does not end the window.
    expect(recent.evidence).toContain("lint run finished clean");
  });

  it("accepts a date for --since", () => {
    const { home } = setupHome();
    const since = at(25).slice(0, 10);
    const res = runSheal(home, ["asks", "--since", since, "-f", "json"]);
    expect(res.status, res.stderr).toBe(0);
    const texts = JSON.parse(res.stdout).asks.map((a: { text: string }) => a.text);
    expect(texts).toContain("Set up the demo app skeleton");
  });

  it("rejects an unreadable --since instead of guessing", () => {
    const { home } = setupHome();
    const res = runSheal(home, ["asks", "--since", "whenever"]);
    expect(res.status).not.toBe(0);
    expect(res.stderr).toMatch(/--since/);
  });

  it("assigns statuses: waiting, dropped and done", () => {
    const { home } = setupHome();
    const report = asksJson(home);
    const byText = (prefix: string) => report.asks.find((a: { text: string }) => a.text.startsWith(prefix));

    expect(byText("Rotate the deploy key").status).toBe("waiting");
    expect(byText("Write a changelog entry for the health check").status).toBe("dropped");
    expect(report.counts.byStatus.waiting).toBeGreaterThanOrEqual(1);
  });

  it("lists subagent briefs as agent asks linked to the parent session", () => {
    const { home, sessionId } = setupHome();
    const report = asksJson(home);
    const agentAsk = report.asks.find((a: { asker: string }) => a.asker === "agent");
    expect(agentAsk).toMatchObject({ parentSessionId: sessionId, status: "done" });
    expect(agentAsk.text).toContain("changelog entry");
    expect(agentAsk.evidence).toContain("CHANGELOG.md");
  });

  it("hides automation unless asked", () => {
    const { home } = setupHome();
    expect(asksJson(home).asks.some((a: { asker: string }) => a.asker === "automation")).toBe(false);
    expect(asksJson(home, ["--automation"]).asks.some((a: { asker: string }) => a.asker === "automation")).toBe(true);
  });

  it("filters by project", () => {
    const { home } = setupHome();
    const report = asksJson(home, ["--project", "other-site"]);
    expect(report.asks.map((a: { text: string }) => a.text)).toEqual(["Fix the broken link in the footer"]);
  });

  it("names the project after the session's cwd, even when the slug lost an underscore", () => {
    const { home } = setupHome();
    const dir = join(home, ".claude", "projects", "-work-my-notes");
    mkdirSync(dir, { recursive: true });
    const id = "77777777-6666-5555-4444-333333333333";
    const bookkeeping = Array.from({ length: 6 }, (_, i) => ({ type: "mode", mode: "normal", n: i }));
    writeJsonl(join(dir, `${id}.jsonl`), [
      ...bookkeeping,
      user(id, "/work/my_notes", at(1), "Tidy up the notes index"),
      assistant(id, "/work/my_notes", at(1, 1), "Tidied."),
    ]);
    const report = asksJson(home, ["--project", "my_notes"]);
    expect(report.asks).toHaveLength(1);
    expect(report.asks[0]).toMatchObject({ project: "my_notes", cwd: "/work/my_notes" });
  });

  it("masks secrets in the output", () => {
    const { home } = setupHome();
    const res = runSheal(home, ["asks", "--since", "7d", "-f", "json"]);
    expect(res.stdout).not.toContain("Zz9Zz9Zz9Zz9");
    const md = runSheal(home, ["asks", "--since", "7d"]);
    expect(md.stdout).not.toContain("Zz9Zz9Zz9Zz9");
  });

  it("prints markdown grouped by status, loose ends first, with the asker's name", () => {
    const { home } = setupHome();
    const res = runSheal(home, ["asks", "--since", "7d", "--me", "sam"]);
    expect(res.status, res.stderr).toBe(0);
    const out = res.stdout;
    const waiting = out.indexOf("## Waiting on sam");
    const done = out.indexOf("## Done");
    expect(waiting).toBeGreaterThan(-1);
    expect(done).toBeGreaterThan(waiting);
    expect(out).toContain("Rotate the deploy key");
    expect(out).toContain("sam");
  });

  it("reads Codex sessions with per-message timestamps", () => {
    const { home } = setupHome();
    const dir = join(home, ".codex", "sessions", "2026", "01", "01");
    mkdirSync(dir, { recursive: true });
    const id = "0aaaaaaa-bbbb-7ccc-8ddd-eeeeeeeeeeee";
    writeJsonl(join(dir, `rollout-2026-01-01T00-00-00-${id}.jsonl`), [
      { timestamp: at(30), type: "session_meta", payload: { id, cwd: "/work/codex-proj", timestamp: at(30), cli_version: "0.1.0" } },
      { timestamp: at(30), type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "# AGENTS.md instructions for /work/codex-proj\n<INSTRUCTIONS>x</INSTRUCTIONS>" }] } },
      { timestamp: at(2), type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "List the scripts in package.json" }] } },
      { timestamp: at(2, 1), type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "There are three scripts: build, test and lint." }] } },
    ]);
    const report = asksJson(home);
    const codexAsk = report.asks.find((a: { agent: string }) => a.agent === "codex");
    expect(codexAsk).toMatchObject({ text: "List the scripts in package.json", project: "codex-proj", status: "done", asker: "me" });
  });
});
