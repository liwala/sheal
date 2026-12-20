import { describe, it, expect, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  buildAnalysisPrompt,
  buildSearchTermsPrompt,
  extractKeywordsLocally,
  loadAllAvailable,
  parseSearchTerms,
  searchSessions,
} from "../src/commands/ask.js";

// The three phases of `sheal ask` are reusable on their own, so evals can
// score search-term extraction, retrieval and the analysis prompt separately.
describe("ask pipeline pieces", () => {
  let root: string | undefined;

  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
    root = undefined;
  });

  it("builds the search-term prompt and parses its comma or newline output", () => {
    expect(buildSearchTermsPrompt("what TTL did we pick for the cache?")).toContain(
      "Question: what TTL did we pick for the cache?",
    );
    expect(parseSearchTerms("TTL, rates-cache\nCache\nSearch terms: x")).toEqual(["ttl", "rates-cache", "cache"]);
  });

  it("extracts local keywords without stop words", () => {
    expect(extractKeywordsLocally("What TTL did we pick for the rates cache?")).toEqual([
      "ttl",
      "pick",
      "rates",
      "cache",
    ]);
  });

  it("loads project sessions from an explicit Claude root, searches them and builds the analysis prompt", async () => {
    root = mkdtempSync(join(tmpdir(), "sheal-ask-root-"));
    const dir = join(root, ".claude", "projects", "-synthetic-demo");
    mkdirSync(dir, { recursive: true });
    const sessionId = "33333333-3333-4333-8333-333333333333";
    writeFileSync(
      join(dir, `${sessionId}.jsonl`),
      [
        {
          type: "user",
          uuid: "u1",
          sessionId,
          cwd: "/synthetic/demo",
          timestamp: "2026-06-10T10:00:00.000Z",
          message: { role: "user", content: "Set the rates cache TTL to 90 seconds" },
        },
        {
          type: "assistant",
          uuid: "a1",
          sessionId,
          cwd: "/synthetic/demo",
          timestamp: "2026-06-10T10:00:05.000Z",
          message: { role: "assistant", content: [{ type: "text", text: "The rates cache TTL is now 90 seconds." }] },
        },
      ]
        .map((l) => JSON.stringify(l))
        .join("\n") + "\n",
    );

    const checkpoints = await loadAllAvailable("/synthetic/demo", 10, { claude: { root: join(root, ".claude") } });
    expect(checkpoints).toHaveLength(1);

    const matches = searchSessions(checkpoints, ["ttl"]);
    expect(matches.map((m) => m.sessionId)).toEqual([sessionId]);

    const prompt = buildAnalysisPrompt("What TTL did we pick?", matches);
    expect(prompt).toContain("**User's question:** What TTL did we pick?");
    expect(prompt).toContain("USER: Set the rates cache TTL to 90 seconds");
  });
});
