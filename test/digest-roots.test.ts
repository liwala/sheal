import { describe, it, expect, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadSessionsInWindow } from "../src/digest/loader.js";
import {
  buildCategorizationPrompt,
  categorizePrompts,
  enrichWithLLM,
  isNoise,
  parseCategorizationOutput,
} from "../src/digest/categorize.js";
import type { RawPrompt } from "../src/digest/types.js";

describe("loadSessionsInWindow with explicit roots", () => {
  let root: string | undefined;

  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
    root = undefined;
  });

  it("reads Claude and Codex sessions from the given roots instead of the home directory", () => {
    root = mkdtempSync(join(tmpdir(), "sheal-digest-roots-"));
    const claudeDir = join(root, ".claude", "projects", "-synthetic-demo");
    mkdirSync(claudeDir, { recursive: true });
    writeFileSync(
      join(claudeDir, "11111111-1111-4111-8111-111111111111.jsonl"),
      JSON.stringify({
        type: "user",
        uuid: "u1",
        sessionId: "11111111-1111-4111-8111-111111111111",
        cwd: "/synthetic/demo",
        timestamp: "2026-06-10T10:00:00.000Z",
        message: { role: "user", content: "Add a synthetic flag to the export command" },
      }) + "\n",
    );

    const codexDir = join(root, ".codex", "sessions", "2026", "06", "11");
    mkdirSync(codexDir, { recursive: true });
    writeFileSync(
      join(codexDir, "rollout-2026-06-11T09-00-00-22222222-2222-4222-8222-222222222222.jsonl"),
      [
        {
          timestamp: "2026-06-11T09:00:00.000Z",
          type: "session_meta",
          payload: { id: "22222222-2222-4222-8222-222222222222", cwd: "/synthetic/demo", timestamp: "2026-06-11T09:00:00.000Z" },
        },
        {
          timestamp: "2026-06-11T09:00:05.000Z",
          type: "response_item",
          payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Split the synthetic core module" }] },
        },
      ]
        .map((l) => JSON.stringify(l))
        .join("\n") + "\n",
    );

    const result = loadSessionsInWindow({
      since: new Date("2026-06-01T00:00:00Z"),
      until: new Date("2026-06-30T00:00:00Z"),
      roots: { claude: join(root, ".claude"), codex: join(root, ".codex"), amp: join(root, ".amp") },
    });

    expect(result.prompts.map((p) => `${p.agent}:${p.text}`).sort()).toEqual([
      "claude:Add a synthetic flag to the export command",
      "codex:Split the synthetic core module",
    ]);
  });
});

describe("digest categorization helpers", () => {
  it("flags injected context as noise and keeps typed prompts", () => {
    expect(isNoise("<system-reminder>The user opened a file</system-reminder>")).toBe(true);
    expect(isNoise("Fix the off-by-one in the pagination helper")).toBe(false);
  });

  it("parses ID|CATEGORY lines and ignores NONE and unknown categories", () => {
    const parsed = parseCategorizationOutput("0|SKILLS\n1|NONE\n 2|CLAUDE_MD \n3|BOGUS\nnoise line");
    expect([...parsed.entries()]).toEqual([
      [0, "SKILLS"],
      [2, "CLAUDE_MD"],
    ]);
  });

  it("builds a prompt that lists every item with its id", () => {
    const prompt = buildCategorizationPrompt([
      { id: 0, description: "Use pnpm in this repo", count: 2 },
      { id: 1, description: "Draft the release announcement", count: 1 },
    ]);
    expect(prompt).toContain("0|2x|Use pnpm in this repo");
    expect(prompt).toContain("1|1x|Draft the release announcement");
  });

  it("enriches uncategorized prompts through an injected model call", async () => {
    const prompts: RawPrompt[] = [
      { text: "Use pnpm instead of npm in this repo", sessionId: "s", project: "p", agent: "claude", timestamp: "" },
      { text: "Every morning at 9 check the build", sessionId: "s", project: "p", agent: "claude", timestamp: "" },
    ];
    const regex = categorizePrompts(prompts);
    expect(regex.uncategorized.map((i) => i.description)).toEqual(["Use pnpm instead of npm in this repo"]);

    const seen: string[] = [];
    const enriched = await enrichWithLLM(regex, async (prompt) => {
      seen.push(prompt);
      return "0|CLAUDE_MD";
    });

    expect(seen).toHaveLength(1);
    expect(enriched.categories.CLAUDE_MD.map((i) => i.description)).toEqual(["Use pnpm instead of npm in this repo"]);
    expect(enriched.uncategorized).toEqual([]);
  });
});
