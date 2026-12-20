import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { runWorldChecks } from "../src/asks/world.js";
import type { Ask } from "../src/asks/loader.js";

// The git world check against a real repository. Invented text only.

let dir: string | undefined;
afterEach(() => dir && rmSync(dir, { recursive: true, force: true }));

describe("the git world check", () => {
  it("finds a commit made earlier in the day than the time the check runs", () => {
    dir = mkdtempSync(join(tmpdir(), "sheal-world-git-"));
    // Just after midnight, two days ago: earlier in its day than almost any time this test runs.
    const day = new Date(Date.now() - 2 * 86_400_000).toISOString().slice(0, 10);
    const when = `${day}T00:00:30Z`;
    const env = {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.org",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.org",
      GIT_AUTHOR_DATE: when,
      GIT_COMMITTER_DATE: when,
    };
    spawnSync("git", ["-C", dir, "init", "-q"], { env });
    writeFileSync(join(dir, "plan-b.md"), "fixed\n");
    spawnSync("git", ["-C", dir, "add", "plan-b.md"], { env });
    expect(spawnSync("git", ["-C", dir, "commit", "-q", "-m", "docs: fix the typo in plan B"], { env }).status).toBe(0);

    const ask: Ask = {
      id: "a1",
      timestamp: `${day}T00:00:01Z`,
      agent: "claude-code",
      project: "demo",
      cwd: dir,
      sessionId: "s1",
      asker: "me",
      text: "Fix the typo in plan-b.md",
      followUps: [],
      status: "open",
      reason: "",
      evidence: "I'll fix plan-b.md after lunch.",
      judgedBy: "heuristic",
    };
    const r = runWorldChecks(ask, { github: false, git: true, files: false });
    expect(r.closure).toMatchObject({ source: "git" });
  });
});
