import { describe, it, expect, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { hasAmpSessions, listAmpProjects, listAmpSessionsForProject, listAmpThreadFiles } from "@liwala/agent-sessions";

// Amp threads can be read from an explicit root (a fake home, a pulled
// staging dir, an eval dataset) instead of only ~/.amp, like the Claude and
// Codex readers already allow.
describe("Amp reader with an explicit root", () => {
  let root: string | undefined;

  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
    root = undefined;
  });

  function makeRoot(): string {
    root = mkdtempSync(join(tmpdir(), "sheal-amp-root-"));
    const thread = join(root, ".amp", "file-changes", "T-synthetic-1");
    mkdirSync(thread, { recursive: true });
    writeFileSync(
      join(thread, "toolu_1.0"),
      JSON.stringify({
        id: "toolu_1",
        uri: "file:///synthetic/demo/src/a.ts",
        before: "",
        after: "x",
        diff: "+x",
        isNewFile: true,
        reverted: false,
        timestamp: 1_700_000_000_000,
      }),
    );
    writeFileSync(
      join(thread, "toolu_2.0"),
      JSON.stringify({
        id: "toolu_2",
        uri: "file:///synthetic/demo/src/b.ts",
        before: "a",
        after: "b",
        diff: "-a\n+b",
        isNewFile: false,
        reverted: true,
        timestamp: 1_700_000_001_000,
      }),
    );
    return root;
  }

  it("finds threads, projects and file changes under the given root", () => {
    const dir = makeRoot();

    expect(hasAmpSessions({ root: dir })).toBe(true);

    const projects = listAmpProjects({ root: dir });
    expect(projects.map((p) => p.projectPath)).toEqual(["/synthetic/demo/src"]);

    const sessions = listAmpSessionsForProject("/synthetic/demo/src", { root: dir });
    expect(sessions.map((s) => s.sessionId)).toEqual(["T-synthetic-1"]);

    const files = listAmpThreadFiles("T-synthetic-1", { root: dir });
    expect(files.map((f) => f.filePath)).toEqual(["/synthetic/demo/src/a.ts", "/synthetic/demo/src/b.ts"]);
    expect(files.filter((f) => f.reverted)).toHaveLength(1);
  });

  it("accepts the .amp directory itself as the root", () => {
    const dir = makeRoot();
    expect(listAmpThreadFiles("T-synthetic-1", { root: join(dir, ".amp") })).toHaveLength(2);
  });
});
