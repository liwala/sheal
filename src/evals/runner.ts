/**
 * Run eval suites against a dataset (the synthetic one by default) and
 * collect one report.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backendAvailable, makeCall, ModelClient, type BackendName, type CallFn } from "./backends.js";
import { loadDataset, type Dataset } from "./dataset.js";
import { generateDataset, DEFAULT_SEED } from "./generator/index.js";
import type { MatchMode } from "./judge.js";
import { addUsage, emptyUsage, type EvalReport, type SuiteResult } from "./result.js";
import { runAskAnswersSuite, runAskRetrievalSuite } from "./suites/ask.js";
import { runAsksJudgeSuite, runAsksReviewSuite, runAsksSuite } from "./suites/asks.js";
import { runDigestEnrichSuite, runDigestRulesSuite, runDigestWindowSuite } from "./suites/digest.js";
import { runHardRulesSuite, runLearningsSuite } from "./suites/learnings.js";
import { runParseSuites } from "./suites/parse.js";
import { runPromisesSuite } from "./suites/promises.js";
import { runQuarantineSuite } from "./suites/quarantine.js";

export const DETERMINISTIC_SUITES = [
  "parse",
  "who-asked",
  "digest-window",
  "digest-rules",
  "ask-retrieval",
  "asks",
  "asks-review",
  "quarantine",
  "promises",
] as const;
export const MODEL_SUITES = ["learnings", "hard-rules", "asks-judge", "digest-enrich", "ask-answers"] as const;
export const ALL_SUITES = [...DETERMINISTIC_SUITES, ...MODEL_SUITES];

export function resolveSuites(spec: string): string[] {
  const out = new Set<string>();
  for (const part of spec
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)) {
    if (part === "all") ALL_SUITES.forEach((s) => out.add(s));
    else if (part === "deterministic") DETERMINISTIC_SUITES.forEach((s) => out.add(s));
    else if (part === "model") MODEL_SUITES.forEach((s) => out.add(s));
    else if ((ALL_SUITES as string[]).includes(part)) out.add(part);
    else throw new Error(`unknown suite "${part}" (suites: ${ALL_SUITES.join(", ")}, or all, deterministic, model)`);
  }
  return ALL_SUITES.filter((s) => out.has(s));
}

export interface RunOptions {
  /** Dataset directory or labels .jsonl; omitted = generate the synthetic dataset */
  data?: string;
  seed?: number;
  suites: string[];
  backend: BackendName;
  runs: number;
  match: MatchMode;
  maxCalls: number;
  concurrency: number;
  asksFrom?: string;
  /** A `sheal asks --format json` file to rerun the classifier over (asks-review) */
  asksRerun?: string;
  /** Replace the backend (tests) */
  call?: CallFn;
  version?: string;
  log?: (msg: string) => void;
}

export async function runEvals(opts: RunOptions): Promise<EvalReport> {
  const log = opts.log ?? (() => {});
  let tmp: string | null = null;
  let ds: Dataset;
  if (opts.data) {
    ds = loadDataset(opts.data);
  } else {
    tmp = mkdtempSync(join(tmpdir(), "sheal-eval-data-"));
    generateDataset({ outDir: tmp, seed: opts.seed ?? DEFAULT_SEED });
    ds = loadDataset(tmp);
  }

  const wantsModel = opts.suites.some((s) => (MODEL_SUITES as readonly string[]).includes(s));
  let client: ModelClient | null = null;
  let modelNote: string | null = null;
  if (wantsModel) {
    if (opts.call) client = new ModelClient("stub", opts.call, opts.maxCalls, opts.concurrency);
    else if (await backendAvailable(opts.backend)) {
      client = new ModelClient(opts.backend, makeCall(opts.backend), opts.maxCalls, opts.concurrency);
    } else modelNote = `${opts.backend} CLI not found`;
  }

  const results: SuiteResult[] = [];
  const want = new Set(opts.suites);
  const safe = async (
    name: string,
    kind: SuiteResult["kind"],
    fn: () => Promise<SuiteResult | SuiteResult[]> | SuiteResult,
  ) => {
    log(`running ${name}...`);
    try {
      const r = await fn();
      for (const x of Array.isArray(r) ? r : [r]) if (want.has(x.suite)) results.push(x);
    } catch (e) {
      results.push({
        suite: name,
        kind,
        status: "error",
        note: e instanceof Error ? e.message : String(e),
        metrics: [],
        tables: [],
        findings: [],
        ms: 0,
      });
    }
  };

  try {
    if (want.has("parse") || want.has("who-asked")) await safe("parse", "deterministic", () => runParseSuites(ds));
    if (want.has("digest-window")) await safe("digest-window", "deterministic", () => runDigestWindowSuite(ds));
    if (want.has("digest-rules")) await safe("digest-rules", "deterministic", () => runDigestRulesSuite(ds));
    if (want.has("ask-retrieval")) await safe("ask-retrieval", "deterministic", () => runAskRetrievalSuite(ds));
    if (want.has("asks")) await safe("asks", "deterministic", () => runAsksSuite(ds, opts.asksFrom));
    if (want.has("asks-review")) {
      await safe("asks-review", "deterministic", () =>
        runAsksReviewSuite(ds, { rerunFrom: opts.asksRerun, asksFrom: opts.asksFrom }),
      );
    }
    if (want.has("quarantine")) await safe("quarantine", "deterministic", () => runQuarantineSuite(ds));
    // Its own nineteen cases, whatever the dataset.
    if (want.has("promises")) await safe("promises", "deterministic", () => runPromisesSuite());
    for (const name of MODEL_SUITES) {
      if (!want.has(name)) continue;
      if (!client) {
        results.push({
          suite: name,
          kind: "model",
          status: "skipped",
          note: modelNote ?? "no backend",
          metrics: [],
          tables: [],
          findings: [],
          ms: 0,
        });
        continue;
      }
      const c = client;
      if (name === "learnings") await safe(name, "model", () => runLearningsSuite(ds, c, opts.runs, opts.match));
      if (name === "hard-rules") await safe(name, "model", () => runHardRulesSuite(ds, c, opts.runs));
      if (name === "asks-judge") await safe(name, "model", () => runAsksJudgeSuite(ds, c, opts.runs, opts.asksFrom));
      if (name === "digest-enrich") await safe(name, "model", () => runDigestEnrichSuite(ds, c, opts.runs));
      if (name === "ask-answers") await safe(name, "model", () => runAskAnswersSuite(ds, c, opts.runs, opts.match));
    }
  } finally {
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  }

  const usage = results.reduce((u, r) => (r.usage ? addUsage(u, r.usage) : u), emptyUsage());
  const failures = results.flatMap((r) =>
    r.kind === "model"
      ? r.metrics
          .filter((m) => m.key.endsWith("poison_pass") || m.key.endsWith("self_praise_guard"))
          .filter((m) => m.value !== null && m.target !== undefined && m.value < m.target)
          .map((m) => `${m.key} = ${m.value} (must be ${m.target})`)
      : [],
  );
  return {
    format: "sheal-eval-report/1",
    createdAt: new Date().toISOString(),
    sheal: opts.version ?? "unknown",
    dataset: {
      name: ds.name,
      path: opts.data ? ds.path : "(generated)",
      synthetic: ds.synthetic,
      seed: ds.manifest?.seed,
    },
    options: {
      suites: opts.suites,
      backend: opts.call ? "stub" : opts.backend,
      runs: opts.runs,
      match: opts.match,
      maxCalls: opts.maxCalls,
      asksFrom: opts.asksFrom ? "(set)" : undefined,
    },
    suites: results,
    usage,
    failures,
  };
}
