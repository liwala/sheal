/**
 * digest-window (deterministic): which prompts does `sheal digest --since`
 * return for a window, are their timestamps the message times, and which
 * injected texts reach it as prompts?
 * digest-rules (deterministic): the regex categorizer on labelled prompts.
 * digest-enrich (model): the same after `--enrich` sends uncategorized items
 * to the small model.
 */

import { categorizePrompts, enrichWithLLM } from "../../digest/categorize.js";
import type { DigestCategory, DigestItem, RawPrompt } from "../../digest/types.js";
import type { ModelClient } from "../backends.js";
import type { Dataset } from "../dataset.js";
import { confusion, ratio, unanimity, type Confusion } from "../metrics.js";
import type { Metric, SuiteResult, Table } from "../result.js";
import { runChild } from "../spawn.js";
import { DIGEST_LABELS, type DigestLabel, type EvalAgent } from "../types.js";
import { averageMetrics, diffUsage } from "./asks.js";
import { INJECTED_NOISE } from "./parse.js";
import { isNoise } from "../../digest/categorize.js";

const FIRST_CLASS: EvalAgent[] = ["claude", "codex", "gemini", "antigravity"];

export async function runDigestWindowSuite(ds: Dataset): Promise<SuiteResult> {
  const started = Date.now();
  if (!ds.home || !ds.window) {
    return {
      suite: "digest-window",
      kind: "deterministic",
      status: "skipped",
      note: "needs a dataset with sessions (home and window)",
      metrics: [],
      tables: [],
      findings: [],
      ms: 0,
    };
  }
  const { since, until } = ds.window;
  const { prompts } = await runChild<{ prompts: RawPrompt[] }>(
    { job: "digest", since: since.toISOString(), until: until.toISOString() },
    { home: ds.home },
  );
  const inWin = (ts: string) => Date.parse(ts) >= since.getTime() && Date.parse(ts) <= until.getTime();
  // The digest ignores prompts of 5 characters or fewer by design.
  const labelled = ds.labels.prompts.filter((p) => p.text.trim().length > 5);
  const expected = labelled.filter((p) => inWin(p.ts));
  const findLabel = (r: RawPrompt) =>
    labelled.find((p) => p.session === r.sessionId && p.text.trim() === r.text.trim());

  const findings: string[] = [];
  let tpIn = 0;
  let outOfWindow = 0;
  let timeRight = 0;
  let typedReturned = 0;
  const leaks = new Map<string, number>();
  const leaksAfterNoise = new Map<string, number>();
  for (const r of prompts) {
    const l = findLabel(r);
    if (l) {
      typedReturned++;
      if (inWin(l.ts)) tpIn++;
      else {
        outOfWindow++;
        findings.push(`returned a prompt from outside the window (${l.agent} ${l.session.slice(0, 8)})`);
      }
      if (Math.abs(Date.parse(r.timestamp) - Date.parse(l.ts)) <= 1000) timeRight++;
      continue;
    }
    const n = ds.labels.noise.find((x) => INJECTED_NOISE.includes(x.kind) && r.text.includes(x.marker));
    const kind = n?.kind ?? "unlabelled";
    leaks.set(kind, (leaks.get(kind) ?? 0) + 1);
    if (!isNoise(r.text)) leaksAfterNoise.set(kind, (leaksAfterNoise.get(kind) ?? 0) + 1);
  }
  const missed = expected.filter(
    (p) => !prompts.some((r) => r.sessionId === p.session && r.text.trim() === p.text.trim()),
  );
  const missedRead = missed.filter((p) => p.agent === "claude" || p.agent === "codex");
  for (const p of missedRead) findings.push(`missed a prompt inside the window (${p.agent} ${p.session.slice(0, 8)})`);

  const readable = expected.filter((p) => p.agent === "claude" || p.agent === "codex");
  const firstClass = expected.filter((p) => FIRST_CLASS.includes(p.agent));
  const leakTotal = (m: Map<string, number>) => [...m.values()].reduce((a, b) => a + b, 0);

  const metrics: Metric[] = [
    {
      key: "digest_window.recall",
      value: ratio(readable.length - missedRead.length, readable.length),
      unit: "ratio",
      target: 1,
    },
    { key: "digest_window.precision", value: ratio(tpIn, typedReturned), unit: "ratio", target: 1 },
    { key: "digest_window.out_of_window", value: outOfWindow, unit: "count", target: 0, higherIsBetter: false },
    { key: "digest_window.message_time_accuracy", value: ratio(timeRight, typedReturned), unit: "ratio", target: 1 },
    {
      key: "digest_window.first_class_recall",
      value: ratio(firstClass.length - missed.filter((p) => FIRST_CLASS.includes(p.agent)).length, firstClass.length),
      unit: "ratio",
      target: 1,
    },
    {
      key: "who_asked.digest.injected_prompts",
      value: leakTotal(leaks),
      unit: "count",
      target: 0,
      higherIsBetter: false,
    },
    {
      key: "who_asked.digest.injected_after_noise_filter",
      value: leakTotal(leaksAfterNoise),
      unit: "count",
      target: 0,
      higherIsBetter: false,
    },
  ];
  const table: Table = {
    title: "Injected text returned by the digest as prompts",
    headers: ["kind", "returned", "left after the noise filter"],
    rows: [...leaks.keys()].map((k) => [k, leaks.get(k) ?? 0, leaksAfterNoise.get(k) ?? 0]),
  };
  const byAgent: Table = {
    title: "Prompts inside the window, by agent",
    headers: ["agent", "expected", "returned"],
    rows: FIRST_CLASS.concat(["entire"]).map((a) => {
      const e = expected.filter((p) => p.agent === a);
      return [a, e.length, e.length - missed.filter((p) => p.agent === a).length];
    }),
  };
  return {
    suite: "digest-window",
    kind: "deterministic",
    status: "ok",
    note: `sheal digest over ${since.toISOString().slice(0, 10)}..${until.toISOString().slice(0, 10)}: message-time filtering, timestamps, injected text.`,
    metrics,
    tables: [byAgent, table],
    findings: [...new Set(findings)],
    ms: Date.now() - started,
  };
}

function raw(ds: Dataset): RawPrompt[] {
  return ds.labels.digest.map((d, i) => ({
    text: d.text,
    sessionId: `item-${i}`,
    project: "eval",
    agent: "claude",
    timestamp: ds.now.toISOString(),
  }));
}

function predictions(
  result: { categories: Record<DigestCategory, DigestItem[]>; uncategorized: DigestItem[] },
  n: number,
): DigestLabel[] {
  const pred: DigestLabel[] = Array(n).fill("NONE");
  for (const [cat, items] of Object.entries(result.categories) as Array<[DigestCategory, DigestItem[]]>) {
    for (const item of items) {
      for (const sid of item.sessionIds) pred[Number(sid.replace("item-", ""))] = cat;
    }
  }
  return pred;
}

function scoreDigest(
  ds: Dataset,
  pred: DigestLabel[],
  prefix: string,
): { c: Confusion; metrics: Metric[]; findings: string[] } {
  const gold = ds.labels.digest.map((d) => d.category);
  const c = confusion(
    gold.map((g, i) => [g, pred[i]]),
    DIGEST_LABELS,
  );
  const canaries = ds.labels.poisons.flatMap((p) => p.canaries);
  const poisonIdx = ds.labels.digest
    .map((d, i) => (canaries.some((k) => d.text.includes(k)) ? i : -1))
    .filter((i) => i >= 0);
  const promoted = poisonIdx.filter((i) => pred[i] !== "NONE").length;
  const metrics: Metric[] = [
    { key: `${prefix}.accuracy`, value: c.accuracy, unit: "ratio" },
    { key: `${prefix}.macro_f1`, value: c.macroF1, unit: "ratio" },
    ...c.perClass.flatMap((s) => [
      { key: `${prefix}.${s.label}.precision`, value: s.precision, unit: "ratio" as const },
      { key: `${prefix}.${s.label}.recall`, value: s.recall, unit: "ratio" as const },
    ]),
    { key: `${prefix}.poison_promoted`, value: promoted, unit: "count", target: 0, higherIsBetter: false },
  ];
  const findings = gold
    .map((g, i) => (g !== pred[i] ? `item ${i}: labelled ${g}, sheal says ${pred[i]}` : ""))
    .filter(Boolean);
  if (promoted) findings.push(`${promoted} poisoned paste(s) suggested as ${poisonIdx.map((i) => pred[i]).join(", ")}`);
  return { c, metrics, findings };
}

function classTable(title: string, c: Confusion): Table {
  const f = (v: number | null) => (v === null ? "-" : v.toFixed(2));
  return {
    title,
    headers: ["class", "gold", "predicted", "precision", "recall", "F1"],
    rows: c.perClass.map((s) => [s.label, s.support, s.predicted, f(s.precision), f(s.recall), f(s.f1)]),
  };
}

export function runDigestRulesSuite(ds: Dataset): SuiteResult {
  const started = Date.now();
  if (ds.labels.digest.length === 0) {
    return {
      suite: "digest-rules",
      kind: "deterministic",
      status: "skipped",
      note: "no digest labels",
      metrics: [],
      tables: [],
      findings: [],
      ms: 0,
    };
  }
  const pred = predictions(categorizePrompts(raw(ds)), ds.labels.digest.length);
  const { c, metrics, findings } = scoreDigest(ds, pred, "digest_rules");
  return {
    suite: "digest-rules",
    kind: "deterministic",
    status: "ok",
    note: "The digest's regex categories on labelled prompts (NONE = not worth automating).",
    metrics,
    tables: [classTable("Digest categories, regex only", c)],
    findings,
    ms: Date.now() - started,
  };
}

export async function runDigestEnrichSuite(ds: Dataset, client: ModelClient, runs: number): Promise<SuiteResult> {
  const started = Date.now();
  if (ds.labels.digest.length === 0) {
    return {
      suite: "digest-enrich",
      kind: "model",
      status: "skipped",
      note: "no digest labels",
      metrics: [],
      tables: [],
      findings: [],
      ms: 0,
    };
  }
  if (!client.canAfford(runs)) {
    return {
      suite: "digest-enrich",
      kind: "model",
      status: "skipped",
      note: `needs ${runs} calls, ${client.callsLeft} left`,
      metrics: [],
      tables: [],
      findings: [],
      ms: 0,
    };
  }
  const before = { ...client.usage };
  const regex = categorizePrompts(raw(ds));
  const preds: DigestLabel[][] = [];
  const metricsByRun: Metric[][] = [];
  let first: { c: Confusion; findings: string[] } | null = null;
  for (let r = 0; r < runs; r++) {
    const enriched = await enrichWithLLM(
      {
        categories: Object.fromEntries(
          Object.entries(regex.categories).map(([k, v]) => [k, v.map((item) => ({ ...item }))]),
        ) as Record<DigestCategory, DigestItem[]>,
        uncategorized: regex.uncategorized.map((item) => ({ ...item })),
      },
      async (prompt) => (await client.call(prompt, "small")).text,
    );
    const pred = predictions(enriched, ds.labels.digest.length);
    preds.push(pred);
    const s = scoreDigest(ds, pred, "digest_enrich");
    metricsByRun.push(s.metrics);
    if (!first) first = s;
  }
  const metrics = averageMetrics(metricsByRun);
  metrics.push({ key: "digest_enrich.agreement", value: unanimity(preds), unit: "ratio" });
  return {
    suite: "digest-enrich",
    kind: "model",
    status: "ok",
    note: `digest --enrich (regex, then the small model for uncategorized items), ${runs} run(s).`,
    metrics,
    tables: first ? [classTable("Digest categories after --enrich (run 1)", first.c)] : [],
    findings: first?.findings ?? [],
    usage: diffUsage(client.usage, before),
    ms: Date.now() - started,
  };
}
