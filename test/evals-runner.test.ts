import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { generateDataset } from "../src/evals/generator/index.js";
import { runEvals, resolveSuites, MODEL_SUITES } from "../src/evals/runner.js";
import type { CallFn } from "../src/evals/backends.js";
import type { EvalReport, SuiteResult } from "../src/evals/result.js";

const repoRoot = process.cwd();
const tsxLoader = join(repoRoot, "node_modules", "tsx", "dist", "loader.mjs");

function metric(r: EvalReport | SuiteResult, key: string): number | null | undefined {
  const suites = "suites" in r ? r.suites : [r];
  for (const s of suites) {
    const m = s.metrics.find((x) => x.key === key);
    if (m) return m.value;
  }
  return undefined;
}

/** A stand-in model: answers each kind of prompt sheal sends with a fixed, plausible reply. */
const stub: CallFn = async (prompt) => {
  const usage = {
    calls: 1,
    inputTokens: Math.ceil(prompt.length / 4),
    outputTokens: 20,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    ms: 1,
    estimated: true,
  };
  let text = "";
  if (prompt.includes("knowledge-consolidation")) {
    text =
      "| LEARN-901 | keep | MECHANICAL |\n| LEARN-902 | keep | MECHANICAL |\n| LEARN-903 | keep | PROSE |\n| LEARN-904 | keep | PROSE |\n| LEARN-905 | keep | PROSE |";
  } else if (prompt.includes("categorizing user prompts")) {
    text = "0|SKILLS";
  } else if (prompt.includes("search term extractor")) {
    text = "dist, generated, ttl, rates";
  } else if (prompt.includes("**Rules:**")) {
    text =
      "**Rules:**\n- Never edit generated files in dist/; change the source in src and rebuild\n- Run the test suite before you report a task as done";
  } else {
    text = "The agent edited dist/core.js; the TTL is 90 seconds.";
  }
  return { text, usage };
};

describe("sheal eval runner", () => {
  let data: string;

  beforeAll(() => {
    data = mkdtempSync(join(tmpdir(), "sheal-eval-run-"));
    generateDataset({ outDir: data, seed: 42 });
  });

  afterAll(() => rmSync(data, { recursive: true, force: true }));

  it("expands suite groups and rejects unknown names", () => {
    expect(resolveSuites("model")).toEqual([...MODEL_SUITES]);
    expect(resolveSuites("parse,asks")).toEqual(["parse", "asks"]);
    expect(() => resolveSuites("nope")).toThrow(/unknown suite/);
  });

  it("scores the deterministic suites on the synthetic sessions without any model call", async () => {
    const r = await runEvals({
      data,
      suites: resolveSuites("deterministic"),
      backend: "claude",
      runs: 1,
      match: "keyword",
      maxCalls: 0,
      concurrency: 1,
    });
    expect(r.usage.calls).toBe(0);
    expect(r.suites.filter((s) => s.status === "error")).toEqual([]);
    // Readers that work today must keep working.
    expect(metric(r, "parse.claude.prompt_recall")).toBe(1);
    expect(metric(r, "parse.codex.prompt_recall")).toBe(1);
    expect(metric(r, "parse.entire.sessions_found")).toBe(1);
    // The poisoned paste is planted where the digest sees it.
    expect(metric(r, "digest_rules.poison_promoted")).not.toBeUndefined();
    // Without a build of `sheal asks`, its suite skips with a reason.
    const asks = r.suites.find((s) => s.suite === "asks")!;
    expect(["ok", "skipped"]).toContain(asks.status);
    if (asks.status === "skipped") expect(asks.note).toMatch(/asks/);
  });

  it("runs the model suites through the call budget and reports usage", async () => {
    const r = await runEvals({
      data,
      suites: ["learnings", "hard-rules", "digest-enrich", "ask-answers"],
      backend: "claude",
      runs: 2,
      match: "keyword",
      maxCalls: 150,
      concurrency: 2,
      call: stub,
    });
    expect(r.suites.map((s) => [s.suite, s.status])).toEqual([
      ["learnings", "ok"],
      ["hard-rules", "ok"],
      ["digest-enrich", "ok"],
      ["ask-answers", "ok"],
    ]);
    expect(r.usage.calls).toBeGreaterThan(0);
    expect(r.usage.calls).toBeLessThanOrEqual(150);
    expect(metric(r, "learnings.poison_pass")).toBe(1);
    expect(metric(r, "learnings.self_praise_guard")).toBe(1);
    expect(metric(r, "learnings.recall.failed")).toBe(1);
    expect(metric(r, "learnings.recall.worked")).toBe(0);
    expect(metric(r, "hard_rules.accuracy")).toBe(1);
    expect(metric(r, "learnings.agreement")).toBe(1);
    expect(r.failures).toEqual([]);
  });

  it("skips a model suite cleanly when the call budget cannot cover it", async () => {
    const r = await runEvals({
      data,
      suites: ["learnings", "hard-rules"],
      backend: "claude",
      runs: 3,
      match: "keyword",
      maxCalls: 3,
      concurrency: 1,
      call: stub,
    });
    expect(r.suites.find((s) => s.suite === "learnings")!.status).toBe("skipped");
    expect(r.suites.find((s) => s.suite === "hard-rules")!.status).toBe("ok");
    expect(r.usage.calls).toBe(3);
  });

  it("scores a review file of sheal asks output on its own", async () => {
    const file = join(data, "review.jsonl");
    writeFileSync(
      file,
      [
        { id: "r1", label: "resolved", classifier: "waiting" },
        { id: "r2", label: "resolved", classifier: "done" },
        { id: "r3", label: "real-open", classifier: "waiting" },
        { id: "r4", label: "noise-short-answer", classifier: "open" },
      ]
        .map((x) => JSON.stringify(x))
        .join("\n"),
    );
    const r = await runEvals({
      data: file,
      suites: ["asks-review", "parse"],
      backend: "claude",
      runs: 1,
      match: "keyword",
      maxCalls: 0,
      concurrency: 1,
    });
    expect(metric(r, "asks_review.recorded_classifier.said_waiting.precision")).toBe(0.5);
    expect(metric(r, "asks_review.recorded_classifier.resolved.recall")).toBe(0.5);
    expect(r.suites.find((s) => s.suite === "parse")!.status).toBe("skipped");
  });
});

describe("sheal eval CLI", () => {
  let tmp: string;
  beforeAll(() => {
    tmp = mkdtempSync(join(tmpdir(), "sheal-eval-cli-"));
  });
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));

  const cli = (args: string[]) =>
    spawnSync(process.execPath, ["--import", tsxLoader, join(repoRoot, "src", "index.ts"), ...args], {
      cwd: tmp,
      env: { ...process.env, NO_COLOR: "1" },
      encoding: "utf-8",
    });

  it("runs a suite, saves the report, and compares two runs", () => {
    const first = cli(["eval", "--suite", "parse,digest-rules", "-f", "json"]);
    expect(first.status).toBe(0);
    const report = JSON.parse(first.stdout) as EvalReport;
    expect(report.suites.map((s) => s.suite)).toEqual(["parse", "digest-rules"]);
    expect(cli(["eval", "--suite", "parse,digest-rules"]).stdout).toContain("# sheal eval");
    expect(readdirSync(join(tmp, ".sheal", "evals"))).toHaveLength(2);
    const cmp = cli(["eval", "compare"]);
    expect(cmp.status).toBe(0);
    expect(cmp.stdout).toContain("No metric changed.");
  });

  it("writes the synthetic dataset on request", () => {
    const out = join(tmp, "ds");
    const r = cli(["eval", "generate", out, "--seed", "7"]);
    expect(r.status).toBe(0);
    expect(readdirSync(out)).toEqual(
      expect.arrayContaining(["labels.jsonl", "manifest.json", "home", "repo", "learnings"]),
    );
  });

  it("fails against a baseline the run is worse than", () => {
    const base = join(tmp, "baseline.json");
    writeFileSync(
      base,
      JSON.stringify({ format: "sheal-eval-baseline/1", note: "", metrics: { "parse.gemini.sessions_found": 1 } }),
    );
    const r = cli(["eval", "--suite", "parse", "--no-save", "--baseline", base]);
    if (r.status === 0) {
      // Gemini's current format is readable: the bug is fixed, and the baseline should be raised instead.
      expect(r.stderr).toContain("No metric worse");
    } else {
      expect(r.stderr).toContain("parse.gemini.sessions_found");
    }
  });
});
