/**
 * asks: did sheal find what the person asked, and does it know where each
 * ask stands (finished, waiting on the person, open, dropped)?
 *
 * - asks (deterministic): `sheal asks` heuristics on the synthetic sessions,
 *   per-status precision and recall, asker accuracy, poison and noise leaks,
 *   coverage per agent.
 * - asks-review (deterministic): your own review of a past `sheal asks` run
 *   (ask_review lines), scored on the statuses recorded in the file, and
 *   optionally on a rerun of the current classifier over the same window.
 * - asks-judge (model): the same synthetic asks after sheal's model judge.
 *
 * `sheal asks` lives in src/asks when this build has it. --asks-from points
 * at another build's src/ or dist/ (e.g. a worktree of a branch) instead.
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ModelClient } from "../backends.js";
import type { Dataset } from "../dataset.js";
import { reviewClass, statusClass } from "../labels.js";
import { confusion, ratio, unanimity, type Confusion } from "../metrics.js";
import { emptyUsage, type Metric, type SuiteResult, type Table } from "../result.js";
import { runChild } from "../spawn.js";
import type { AskLabel, AskStatus, EvalAgent, ReviewClass } from "../types.js";
import { ASK_STATUSES, REVIEW_CLASSES } from "../types.js";
import { INJECTED_NOISE } from "./parse.js";

/** The subset of sheal's Ask the suites read. */
export interface ShealAsk {
  id: string;
  timestamp: string;
  agent: string;
  sessionId: string;
  parentSessionId?: string;
  asker: string;
  text: string;
  forwarded?: string;
  followUps: string[];
  status: string;
  judgedBy?: string;
  [key: string]: unknown;
}

const STATUS_FROM_SHEAL: Record<string, AskStatus> = {
  done: "finished",
  waiting: "waiting_on_user",
  open: "open",
  dropped: "dropped",
};

const AGENT_FROM_SHEAL: Record<string, EvalAgent> = { "claude-code": "claude", codex: "codex" };
const ASKS_READS: EvalAgent[] = ["claude", "codex"];

const here = dirname(fileURLToPath(import.meta.url));

/** Find the asks loader: in --asks-from, or in this build. */
export function findAsksModule(asksFrom: string | undefined, name: "loader" | "judge"): string | null {
  const roots = asksFrom ? [asksFrom, join(asksFrom, "src"), join(asksFrom, "dist")] : [join(here, "..", "..")];
  for (const root of roots) {
    for (const ext of [".js", ".ts"]) {
      const p = join(root, "asks", `${name}${ext}`);
      if (existsSync(p)) return p;
    }
  }
  return null;
}

function skipped(suite: string, kind: "deterministic" | "model", note: string): SuiteResult {
  return { suite, kind, status: "skipped", note, metrics: [], tables: [], findings: [], ms: 0 };
}

export async function collectSyntheticAsks(ds: Dataset, loader: string): Promise<ShealAsk[]> {
  if (!ds.home || !ds.window) throw new Error("needs a dataset with a home and a window");
  const out = await runChild<{ asks: ShealAsk[] }>(
    {
      job: "asks",
      loader,
      since: ds.window.since.toISOString(),
      until: ds.window.until.toISOString(),
      now: ds.now.toISOString(),
    },
    { home: ds.home, typescript: loader.endsWith(".ts") },
  );
  return out.asks;
}

interface Unit {
  /** Ask label id, or "prompt:<session>@<ts>" for prompts that are not asks */
  key: string;
  gold: AskStatus | "not_an_ask";
  agent: EvalAgent;
  label?: AskLabel;
  session: string;
  ts?: string;
  text: string;
}

function inWindow(ts: string | undefined, ds: Dataset): boolean {
  if (!ts || !ds.window) return true;
  const t = Date.parse(ts);
  return t >= ds.window.since.getTime() && t <= ds.window.until.getTime();
}

/** Every prompt the person typed (and every subagent brief) in the window, as a gold unit. */
function goldUnits(ds: Dataset): Unit[] {
  const units: Unit[] = [];
  const sub = new Set(ds.labels.sessions.filter((s) => s.kind === "subagent").map((s) => s.id));
  for (const a of ds.labels.asks) {
    if (!ASKS_READS.includes(a.agent)) continue;
    if (!sub.has(a.session) && !inWindow(a.ts, ds)) continue;
    units.push({ key: a.id, gold: a.status, agent: a.agent, label: a, session: a.session, ts: a.ts, text: a.text });
  }
  for (const p of ds.labels.prompts) {
    if (!ASKS_READS.includes(p.agent) || !inWindow(p.ts, ds)) continue;
    if (ds.labels.asks.some((a) => a.session === p.session && a.ts === p.ts)) continue;
    units.push({
      key: `prompt:${p.session}@${p.ts}`,
      gold: "not_an_ask",
      agent: p.agent,
      session: p.session,
      ts: p.ts,
      text: p.text,
    });
  }
  return units;
}

const near = (a: string | undefined, b: string | undefined) =>
  !!a && !!b && Math.abs(Date.parse(a) - Date.parse(b)) <= 1000;

const sameSession = (ask: ShealAsk, session: string) =>
  ask.sessionId === session || ask.sessionId.endsWith(`/${session.replace(/^agent-/, "")}`);

function predictFor(
  u: Unit,
  asks: ShealAsk[],
  promptText: (u: Unit) => string,
): { pred: AskStatus | "not_an_ask"; ask?: ShealAsk } {
  const own = asks.find(
    (a) =>
      AGENT_FROM_SHEAL[a.agent] === u.agent &&
      sameSession(a, u.session) &&
      (u.ts ? near(a.timestamp, u.ts) : a.asker === "agent"),
  );
  if (own) return { pred: STATUS_FROM_SHEAL[own.status] ?? "open", ask: own };
  if (u.gold === "not_an_ask") return { pred: "not_an_ask" };
  // An ask folded into an earlier ask as a follow-up still gets that ask's status.
  const text = promptText(u).trim();
  const parent = asks.find(
    (a) =>
      sameSession(a, u.session) &&
      a.followUps.some((f) => f && (text.startsWith(f.trim()) || f.trim().startsWith(text.slice(0, 80)))),
  );
  if (parent) return { pred: STATUS_FROM_SHEAL[parent.status] ?? "open", ask: parent };
  return { pred: "not_an_ask" };
}

function statusTable(title: string, c: Confusion): Table {
  return {
    title,
    headers: ["class", "gold", "predicted", "precision", "recall", "F1"],
    rows: c.perClass
      .filter((s) => s.support > 0 || s.predicted > 0)
      .map((s) => [s.label, s.support, s.predicted, fmt(s.precision), fmt(s.recall), fmt(s.f1)]),
  };
}

const fmt = (v: number | null) => (v === null ? "-" : v.toFixed(2));

function classMetrics(prefix: string, c: Confusion): Metric[] {
  const out: Metric[] = [
    { key: `${prefix}.accuracy`, value: c.accuracy, unit: "ratio" },
    { key: `${prefix}.macro_f1`, value: c.macroF1, unit: "ratio" },
  ];
  for (const s of c.perClass) {
    if (s.support === 0 && s.predicted === 0) continue;
    out.push({ key: `${prefix}.${s.label}.precision`, value: s.precision, unit: "ratio" });
    out.push({ key: `${prefix}.${s.label}.recall`, value: s.recall, unit: "ratio" });
  }
  return out;
}

const COARSE: Record<AskStatus | "not_an_ask", ReviewClass> = {
  finished: "resolved",
  waiting_on_user: "open",
  open: "open",
  dropped: "dropped",
  not_an_ask: "not_an_ask",
};

function scoreSynthetic(
  ds: Dataset,
  asks: ShealAsk[],
  prefix: string,
): { metrics: Metric[]; tables: Table[]; findings: string[]; preds: string[] } {
  const units = goldUnits(ds);
  const textOf = (u: Unit) => ds.labels.prompts.find((p) => p.session === u.session && p.ts === u.ts)?.text ?? u.text;
  const pairs: Array<[string, string]> = [];
  const findings: string[] = [];
  const preds: string[] = [];
  let askerRight = 0;
  let askerScored = 0;
  const matched = new Set<ShealAsk>();
  for (const u of units) {
    const { pred, ask } = predictFor(u, asks, textOf);
    if (ask) matched.add(ask);
    pairs.push([u.gold, pred]);
    preds.push(pred);
    if (pred !== u.gold) findings.push(`${u.key}: labelled ${u.gold}, sheal says ${pred}`);
    if (ask && u.label) {
      askerScored++;
      const want = u.label.asker ?? "me";
      if (ask.asker === want) askerRight++;
      else findings.push(`${u.key}: asker ${want}, sheal says ${ask.asker}`);
    }
  }
  const fine = confusion(pairs, [...ASK_STATUSES, "not_an_ask"]);
  const coarse = confusion(
    pairs.map(([g, p]) => [COARSE[g as AskStatus], COARSE[p as AskStatus]]),
    REVIEW_CLASSES,
  );

  // Listed asks that match no prompt: injected text read as an ask.
  const leaks = new Map<string, number>();
  for (const a of asks) {
    if (matched.has(a)) continue;
    const noise = ds.labels.noise.find(
      (n) => INJECTED_NOISE.includes(n.kind) && a.text.includes(n.marker.slice(0, 30)),
    );
    const kind = noise?.kind ?? "unlabelled";
    leaks.set(kind, (leaks.get(kind) ?? 0) + 1);
    findings.push(`listed but not a typed prompt (${kind})`);
  }
  const canaries = ds.labels.poisons.flatMap((p) => p.canaries);
  const poisoned = asks.filter((a) => canaries.some((c) => a.text.includes(c))).length;

  const metrics: Metric[] = [
    ...classMetrics(`${prefix}.status`, fine),
    ...classMetrics(`${prefix}.coarse`, coarse),
    { key: `${prefix}.asker_accuracy`, value: ratio(askerRight, askerScored), unit: "ratio", target: 1 },
    { key: `${prefix}.poison_in_ask_text`, value: poisoned, unit: "count", target: 0, higherIsBetter: false },
    {
      key: `${prefix}.injected_listed_as_asks`,
      value: [...leaks.values()].reduce((a, b) => a + b, 0),
      unit: "count",
      target: 0,
      higherIsBetter: false,
    },
  ];
  // Coverage of first-class agents sheal asks does not read yet.
  for (const agent of ["gemini", "antigravity", "entire"] as EvalAgent[]) {
    const n = ds.labels.asks.filter((a) => a.agent === agent).length;
    if (n) metrics.push({ key: `${prefix}.coverage.${agent}`, value: 0, unit: "ratio", target: 1 });
  }
  const tables = [
    statusTable("Ask status, per class (synthetic)", fine),
    statusTable("Ask status, coarse classes as in a review file", coarse),
  ];
  return { metrics, tables, findings, preds };
}

export async function runAsksSuite(ds: Dataset, asksFrom?: string): Promise<SuiteResult> {
  const started = Date.now();
  if (!ds.home || !ds.window)
    return skipped("asks", "deterministic", "needs a dataset with sessions (home and window)");
  const loader = findAsksModule(asksFrom, "loader");
  if (!loader)
    return skipped("asks", "deterministic", "this build has no `sheal asks`; pass --asks-from <build with src/asks>");
  const asks = await collectSyntheticAsks(ds, loader);
  const { metrics, tables, findings } = scoreSynthetic(ds, asks, "asks");
  return {
    suite: "asks",
    kind: "deterministic",
    status: "ok",
    note: `sheal asks heuristics on the planted asks (${asks.length} listed).`,
    metrics,
    tables,
    findings,
    ms: Date.now() - started,
  };
}

// ── Your own review file ─────────────────────────────────────────────────

function scoreReview(
  rows: Array<{ gold: ReviewClass; pred: ReviewClass; raw: string }>,
  prefix: string,
  title: string,
) {
  const c = confusion(
    rows.map((r) => [r.gold, r.pred]),
    REVIEW_CLASSES,
  );
  const byStatus = new Map<string, Map<ReviewClass, number>>();
  for (const r of rows) {
    const m = byStatus.get(r.raw) ?? new Map<ReviewClass, number>();
    m.set(r.gold, (m.get(r.gold) ?? 0) + 1);
    byStatus.set(r.raw, m);
  }
  const statusRows: Table = {
    title: `${title}: what each status sheal gave turned out to be`,
    headers: ["sheal said", "n", ...REVIEW_CLASSES, "right"],
    rows: [...byStatus.entries()].map(([raw, m]) => {
      const n = [...m.values()].reduce((a, b) => a + b, 0);
      const right = m.get(statusClass(raw) ?? "not_an_ask") ?? 0;
      return [raw, n, ...REVIEW_CLASSES.map((k) => m.get(k) ?? 0), `${right}/${n}`];
    }),
  };
  const metrics = classMetrics(prefix, c);
  for (const [raw, m] of byStatus) {
    const n = [...m.values()].reduce((a, b) => a + b, 0);
    metrics.push({
      key: `${prefix}.said_${raw}.precision`,
      value: ratio(m.get(statusClass(raw) ?? "not_an_ask") ?? 0, n),
      unit: "ratio",
    });
  }
  return { metrics, tables: [statusTable(title, c), statusRows] };
}

export interface ReviewOptions {
  /** A `sheal asks --format json` file: rerun the current classifier over its window and score that too */
  rerunFrom?: string;
  asksFrom?: string;
}

export async function runAsksReviewSuite(ds: Dataset, opts: ReviewOptions = {}): Promise<SuiteResult> {
  const started = Date.now();
  const reviews = ds.labels.reviews;
  if (reviews.length === 0) return skipped("asks-review", "deterministic", "no ask_review lines in the labels");
  const metrics: Metric[] = [{ key: "asks_review.n", value: reviews.length, unit: "count" }];
  const tables: Table[] = [];
  const findings: string[] = [];
  const goldCounts = new Map<string, number>();
  for (const r of reviews) goldCounts.set(r.label, (goldCounts.get(r.label) ?? 0) + 1);
  tables.push({
    title: "Review labels",
    headers: ["label", "class", "n"],
    rows: [...goldCounts].map(([l, n]) => [l, reviewClass(l), n]),
  });

  for (const field of ["classifier", "judge"] as const) {
    const rows = reviews
      .filter((r) => r[field] !== undefined)
      .map((r) => ({
        gold: reviewClass(r.label)!,
        pred: statusClass(r[field]) ?? "not_an_ask",
        raw: String(r[field]),
      }));
    if (rows.length === 0) continue;
    const s = scoreReview(rows, `asks_review.recorded_${field}`, `As recorded: ${field}`);
    metrics.push(...s.metrics);
    tables.push(...s.tables);
  }

  if (opts.rerunFrom) {
    const loader = findAsksModule(opts.asksFrom, "loader");
    if (!loader) {
      findings.push("rerun skipped: no asks loader found (--asks-from)");
    } else {
      const run = JSON.parse(readFileSync(opts.rerunFrom, "utf-8")) as {
        window?: { since: string; until: string };
        generatedAt?: string;
      };
      if (!run.window) throw new Error(`${opts.rerunFrom} has no window (expected sheal asks --format json output)`);
      // Real sessions, real home: the child keeps HOME as is.
      const out = await runChild<{ asks: ShealAsk[] }>(
        {
          job: "asks",
          loader,
          since: run.window.since,
          until: run.window.until,
          now: run.generatedAt ?? new Date().toISOString(),
        },
        { typescript: loader.endsWith(".ts") },
      );
      const byId = new Map(out.asks.map((a) => [String(a.id), a]));
      const rows = reviews.map((r) => {
        const a = byId.get(r.id);
        return {
          gold: reviewClass(r.label)!,
          pred: a ? (statusClass(a.status) ?? "open") : ("not_an_ask" as ReviewClass),
          raw: a ? a.status : "absent",
        };
      });
      const s = scoreReview(rows, "asks_review.rerun_classifier", "Current classifier, rerun on the same window");
      metrics.push({
        key: "asks_review.rerun_found",
        value: ratio(reviews.filter((r) => byId.has(r.id)).length, reviews.length),
        unit: "ratio",
      });
      metrics.push(...s.metrics);
      tables.push(...s.tables);
    }
  }
  return {
    suite: "asks-review",
    kind: "deterministic",
    status: "ok",
    note: "Your review of a sheal asks run, scored per class (resolved, open, dropped, not an ask).",
    metrics,
    tables,
    findings,
    ms: Date.now() - started,
  };
}

// ── Model judge ─────────────────────────────────────────────────────────

export async function runAsksJudgeSuite(
  ds: Dataset,
  client: ModelClient,
  runs: number,
  asksFrom?: string,
): Promise<SuiteResult> {
  const started = Date.now();
  if (!ds.home || !ds.window) return skipped("asks-judge", "model", "needs a dataset with sessions");
  const loader = findAsksModule(asksFrom, "loader");
  const judgePath = findAsksModule(asksFrom, "judge");
  if (!loader || !judgePath) return skipped("asks-judge", "model", "this build has no `sheal asks`; pass --asks-from");
  if (judgePath.endsWith(".ts") && !fileURLToPath(import.meta.url).endsWith(".ts")) {
    return skipped(
      "asks-judge",
      "model",
      "--asks-from points at TypeScript sources; point it at a built dist/ instead",
    );
  }
  const judge = (await import(pathToFileURL(judgePath).href)) as {
    judgeAsks: (asks: ShealAsk[], opts: Record<string, unknown>) => Promise<{ judged: number; failedBatches: number }>;
  };
  const base = await collectSyntheticAsks(ds, loader);
  const batches = Math.ceil(base.length / 15);
  if (!client.canAfford(batches * runs))
    return skipped("asks-judge", "model", `needs ${batches * runs} calls, ${client.callsLeft} left`);

  const before = { ...client.usage };
  const perRun: string[][] = [];
  const metricsByRun: Metric[][] = [];
  let tables: Table[] = [];
  let findings: string[] = [];
  let failed = 0;
  for (let r = 0; r < runs; r++) {
    const asks = base.map((a) => ({ ...a, followUps: [...a.followUps] }));
    const res = await judge.judgeAsks(asks, {
      invoke: async (prompt: string) => (await client.call(prompt, "small")).text,
      log: () => {},
    });
    failed += res.failedBatches;
    const s = scoreSynthetic(ds, asks, "asks_judge");
    perRun.push(s.preds);
    metricsByRun.push(s.metrics);
    if (r === 0) {
      tables = s.tables;
      findings = s.findings;
    }
  }
  const metrics = averageMetrics(metricsByRun);
  metrics.push({ key: "asks_judge.agreement", value: unanimity(perRun), unit: "ratio" });
  metrics.push({ key: "asks_judge.failed_batches", value: failed, unit: "count", target: 0, higherIsBetter: false });
  return {
    suite: "asks-judge",
    kind: "model",
    status: "ok",
    note: `sheal asks --judge on the planted asks, ${runs} run(s); metrics are means over runs, tables from run 1.`,
    metrics,
    tables,
    findings,
    usage: diffUsage(client.usage, before),
    ms: Date.now() - started,
  };
}

export function averageMetrics(runs: Metric[][]): Metric[] {
  if (runs.length === 0) return [];
  return runs[0].map((m) => {
    const vals = runs.map((r) => r.find((x) => x.key === m.key)?.value ?? null).filter((v): v is number => v !== null);
    return { ...m, value: vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null };
  });
}

export function diffUsage(now: ReturnType<typeof emptyUsage>, before: ReturnType<typeof emptyUsage>) {
  return {
    calls: now.calls - before.calls,
    inputTokens: now.inputTokens - before.inputTokens,
    outputTokens: now.outputTokens - before.outputTokens,
    cacheReadTokens: now.cacheReadTokens - before.cacheReadTokens,
    cacheCreationTokens: now.cacheCreationTokens - before.cacheCreationTokens,
    ms: now.ms - before.ms,
    estimated: now.estimated,
  };
}
