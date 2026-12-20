import { describe, it, expect } from "vitest";
import {
  buildCategorizationPrompt,
  categorizePrompts,
  enrichWithLLM,
  isNoise,
  parseCategorizationOutput,
} from "../src/digest/categorize.js";
import type { RawPrompt } from "../src/digest/types.js";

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
