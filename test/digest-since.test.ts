import { describe, it, expect, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";

// `sheal digest --since` must filter by each message's own time, not by when
// the session started. Transcripts here are synthetic.

const repoRoot = process.cwd();
const tsxLoader = join(repoRoot, "node_modules", "tsx", "dist", "loader.mjs");
const NOW = Date.now();
const at = (daysAgo: number, minutes = 0) => new Date(NOW - daysAgo * 86_400_000 + minutes * 60_000).toISOString();

let tmp: string | undefined;
afterEach(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true });
  tmp = undefined;
});

function line(obj: Record<string, unknown>): string {
  return JSON.stringify(obj);
}

function setupHome(): string {
  tmp = mkdtempSync(join(tmpdir(), "sheal-digest-since-"));
  const home = join(tmp, "home");
  const cwd = "/work/long-runner";
  const sessionId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const dir = join(home, ".claude", "projects", "-work-long-runner");
  mkdirSync(dir, { recursive: true });

  const user = (ts: string, text: string) =>
    line({ type: "user", uuid: `u-${ts}`, timestamp: ts, sessionId, cwd, message: { role: "user", content: text } });
  const assistant = (ts: string, input: number) =>
    line({
      type: "assistant",
      uuid: `a-${ts}`,
      timestamp: ts,
      sessionId,
      cwd,
      message: {
        role: "assistant",
        model: "claude-test-model",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "Done." }],
        usage: { input_tokens: input, output_tokens: 1 },
      },
    });

  writeFileSync(
    join(dir, `${sessionId}.jsonl`),
    [
      user(at(20), "Refactor the invoice exporter module"),
      assistant(at(20, 1), 1000),
      user(at(2), "Write tests for the invoice exporter"),
      assistant(at(2, 1), 10),
    ].join("\n") + "\n",
  );

  const codexDir = join(home, ".codex", "sessions", "2026", "01", "01");
  mkdirSync(codexDir, { recursive: true });
  const codexId = "0bbbbbbb-cccc-7ddd-8eee-ffffffffffff";
  writeFileSync(
    join(codexDir, `rollout-2026-01-01T00-00-00-${codexId}.jsonl`),
    [
      line({ timestamp: at(25), type: "session_meta", payload: { id: codexId, cwd: "/work/codex-runner", timestamp: at(25) } }),
      line({ timestamp: at(25), type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Sketch the onboarding email copy" }] } }),
      line({ timestamp: at(1), type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Tighten the onboarding email subject line" }] } }),
    ].join("\n") + "\n",
  );
  return home;
}

function digestJson(home: string) {
  const res = spawnSync(
    process.execPath,
    ["--import", tsxLoader, join(repoRoot, "src", "index.ts"), "digest", "--since", "7 days", "-f", "json"],
    { cwd: home, env: { ...process.env, HOME: home, NO_COLOR: "1" }, encoding: "utf-8" },
  );
  expect(res.status, res.stderr).toBe(0);
  return JSON.parse(res.stdout);
}

function descriptions(report: { categories: Record<string, Array<{ description: string }>>; uncategorized: Array<{ description: string }> }) {
  return [...Object.values(report.categories).flat(), ...report.uncategorized].map((i) => i.description);
}

describe("sheal digest --since", () => {
  it("includes recent prompts from sessions that started before the window", () => {
    const report = digestJson(setupHome());
    const texts = descriptions(report).join("\n");
    expect(texts).toContain("Write tests for the invoice exporter");
    expect(texts).toContain("Tighten the onboarding email subject line");
    expect(report.totalSessions).toBe(2);
  });

  it("leaves out prompts and tokens from before the window", () => {
    const report = digestJson(setupHome());
    const texts = descriptions(report).join("\n");
    expect(texts).not.toContain("Refactor the invoice exporter module");
    expect(texts).not.toContain("Sketch the onboarding email copy");
    expect(report.totalPrompts).toBe(2);
    expect(report.tokens.totalInput).toBe(10);
  });
});
