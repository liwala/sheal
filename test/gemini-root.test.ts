import { describe, it, expect, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { hasGeminiSessions, listGeminiProjects, listGeminiSessionsForProject, loadGeminiSession } from "@liwala/agent-sessions";

// The Gemini reader can be pointed at an explicit root (a fake home or an
// eval dataset), like the Claude, Codex and Amp readers.
describe("Gemini reader with an explicit root", () => {
  let root: string | undefined;

  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
    root = undefined;
  });

  it("lists and loads sessions under the given root", () => {
    root = mkdtempSync(join(tmpdir(), "sheal-gemini-root-"));
    const projectDir = join(root, ".gemini", "tmp", "synthetic-demo");
    mkdirSync(join(projectDir, "chats"), { recursive: true });
    writeFileSync(join(projectDir, ".project_root"), "/synthetic/demo\n");
    writeFileSync(
      join(projectDir, "chats", "session-2026-06-10T10-00-abcd1234.json"),
      JSON.stringify({
        sessionId: "abcd1234-0000-4000-8000-000000000000",
        projectHash: "h",
        startTime: "2026-06-10T10:00:00.000Z",
        lastUpdated: "2026-06-10T10:05:00.000Z",
        messages: [
          { id: "m1", timestamp: "2026-06-10T10:00:00.000Z", type: "user", content: [{ text: "Add a synthetic flag" }] },
          { id: "m2", timestamp: "2026-06-10T10:00:05.000Z", type: "gemini", content: "Done.", model: "synthetic" },
        ],
      }),
    );

    expect(hasGeminiSessions({ root })).toBe(true);
    expect(listGeminiProjects({ root }).map((p) => p.projectPath)).toEqual(["/synthetic/demo"]);
    expect(listGeminiSessionsForProject("/synthetic/demo", { root }).map((s) => s.sessionId)).toEqual([
      "abcd1234-0000-4000-8000-000000000000",
    ]);
    const loaded = loadGeminiSession("abcd1234-0000-4000-8000-000000000000", { root });
    expect(loaded?.entries.filter((e) => e.role === "user").map((e) => e.content)).toEqual(["Add a synthetic flag"]);
  });
});
