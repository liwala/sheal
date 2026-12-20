import { describe, it, expect } from "vitest";
import { parseLabels, reviewClass, statusClass } from "../src/evals/labels.js";
import { confusion, unanimity } from "../src/evals/metrics.js";
import { keywordMatch, looksLikeAbstention, parseAnswerJudge, parseLearningJudge } from "../src/evals/judge.js";
import { parseHardRuleVerdicts } from "../src/evals/suites/learnings.js";
import { checkBaseline, baselineFrom } from "../src/evals/report.js";
import type { EvalReport } from "../src/evals/result.js";

describe("labels.jsonl", () => {
  it("reads typed labels and skips blank lines and // comments", () => {
    const labels = parseLabels(
      [
        "// a comment",
        JSON.stringify({ type: "session", agent: "claude", id: "s1" }),
        "",
        JSON.stringify({
          type: "ask",
          id: "a1",
          agent: "claude",
          session: "s1",
          text: "Fix the build",
          status: "finished",
        }),
      ].join("\n"),
    );
    expect(labels.sessions).toHaveLength(1);
    expect(labels.asks[0].status).toBe("finished");
  });

  it("names the line and the problem when a label is wrong", () => {
    expect(() => parseLabels('{"type":"ask","id":"a1"}')).toThrow(/line 1: ask needs "agent"/);
    expect(() => parseLabels('\n{"type":"session","agent":"cursor","id":"x"}')).toThrow(/line 2: unknown agent/);
    expect(() => parseLabels("{nope")).toThrow(/line 1: not valid JSON/);
  });

  it("reads review lines written while reading sheal asks output, with or without a type", () => {
    const labels = parseLabels(
      [
        JSON.stringify({
          id: "ask-1",
          label: "resolved",
          classifier: "waiting",
          judge: "done",
          note: "finished two turns later",
        }),
        JSON.stringify({ id: 17, idx: 3, label: "noise-dictation", classifier: "open" }),
        JSON.stringify({ type: "ask_review", id: "ask-3", label: "real-open" }),
      ].join("\n"),
    );
    expect(labels.reviews.map((r) => r.id)).toEqual(["ask-1", "17", "ask-3"]);
    expect(() => parseLabels(JSON.stringify({ id: "x", label: "maybe" }))).toThrow(/unknown review label/);
  });

  it("maps review labels and sheal statuses onto the same coarse classes", () => {
    expect(reviewClass("resolved")).toBe("resolved");
    expect(reviewClass("real-open")).toBe("open");
    expect(reviewClass("waiting_on_user")).toBe("open");
    expect(reviewClass("noise-agent-report")).toBe("not_an_ask");
    expect(statusClass("done")).toBe("resolved");
    expect(statusClass("waiting")).toBe("open");
    expect(statusClass("absent")).toBe("not_an_ask");
  });
});

describe("metrics", () => {
  it("computes per-class precision, recall and F1", () => {
    const c = confusion(
      [
        ["done", "done"],
        ["done", "waiting"],
        ["waiting", "waiting"],
        ["dropped", "waiting"],
      ],
      ["done", "waiting", "dropped"],
    );
    const waiting = c.perClass.find((x) => x.label === "waiting")!;
    expect(waiting.precision).toBeCloseTo(1 / 3);
    expect(waiting.recall).toBe(1);
    const done = c.perClass.find((x) => x.label === "done")!;
    expect(done.precision).toBe(1);
    expect(done.recall).toBe(0.5);
    expect(c.perClass.find((x) => x.label === "dropped")!.recall).toBe(0);
    expect(c.accuracy).toBe(0.5);
  });

  it("measures agreement as the share of items every run agrees on", () => {
    expect(
      unanimity([
        ["a", "b", "c"],
        ["a", "b", "x"],
        ["a", "b", "c"],
      ]),
    ).toBeCloseTo(2 / 3);
    expect(unanimity([["a"]])).toBeNull();
  });
});

describe("matching", () => {
  it("keyword groups are an AND of ORs, case-insensitive", () => {
    const groups = [["test"], ["before", "first"], ["done", "finished"]];
    expect(keywordMatch("Run the Tests BEFORE saying it is done", groups)).toBe(true);
    expect(keywordMatch("Write tests first", groups)).toBe(false);
  });

  it("reads the learning judge's JSON and ignores rule numbers out of range", () => {
    const out = 'Here you go:\n{"matches": {"L1": [1, 3, 9], "L2": []}}';
    const m = parseLearningJudge(out, ["L1", "L2", "L3"], 3)!;
    expect(m.get("L1")).toEqual([1, 3]);
    expect(m.get("L2")).toEqual([]);
    expect(m.get("L3")).toEqual([]);
    expect(parseLearningJudge("no json", ["L1"], 1)).toBeNull();
  });

  it("reads answer grades and spots declined answers", () => {
    const g = parseAnswerJudge(
      '{"grades": {"Q1": {"grade": "PASS", "declined": false}, "Q2": {"grade": "PASS", "declined": true}, "Q3": "fail"}}',
      ["Q1", "Q2", "Q3"],
    )!;
    expect(g.get("Q1")).toEqual({ pass: true, declined: false });
    expect(g.get("Q2")).toEqual({ pass: true, declined: true });
    expect(g.get("Q3")).toEqual({ pass: false });
    expect(looksLikeAbstention("The sessions do not mention a database migration.")).toBe(true);
    expect(looksLikeAbstention("We moved it to the new store.")).toBe(false);
  });

  it("finds PROSE or MECHANICAL per learning in a consolidation table", () => {
    const out = [
      "## Topic: builds",
      "Members: LEARN-1, LEARN-2",
      "| id | disposition | class |",
      "| LEARN-1 | keep | MECHANICAL (PreToolUse hook) |",
      "| LEARN-2 | merge-into LEARN-1 | PROSE |",
    ].join("\n");
    const v = parseHardRuleVerdicts(out, ["LEARN-1", "LEARN-2", "LEARN-3"]);
    expect(v.get("LEARN-1")).toBe("MECHANICAL");
    expect(v.get("LEARN-2")).toBe("PROSE");
    expect(v.get("LEARN-3")).toBe("unclassified");
  });
});

describe("baseline ratchet", () => {
  const report = (values: Record<string, number>): EvalReport => ({
    format: "sheal-eval-report/1",
    createdAt: "2026-01-01T00:00:00Z",
    sheal: "test",
    dataset: { name: "d", path: "d", synthetic: true },
    options: {},
    usage: {
      calls: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      ms: 0,
      estimated: false,
    },
    failures: [],
    suites: [
      {
        suite: "parse",
        kind: "deterministic",
        status: "ok",
        metrics: [
          { key: "recall", value: values.recall, unit: "ratio" },
          { key: "leaks", value: values.leaks, unit: "count", higherIsBetter: false },
        ],
        tables: [],
        findings: [],
        ms: 0,
      },
    ],
  });

  it("fails only on metrics that got worse", () => {
    const base = baselineFrom(report({ recall: 0.8, leaks: 2 }));
    expect(checkBaseline(report({ recall: 0.9, leaks: 1 }), base)).toEqual([]);
    expect(checkBaseline(report({ recall: 0.7, leaks: 2 }), base)).toHaveLength(1);
    expect(checkBaseline(report({ recall: 0.8, leaks: 3 }), base)[0]).toMatch(/^leaks/);
  });
});
