/**
 * Render, save, compare and ratchet eval reports.
 *
 * Reports go to .sheal/evals/<timestamp>/report.{json,md}. A baseline file
 * (evals/baseline.json) holds deterministic metric values a change must not
 * make worse; CI checks every PR against it.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { EvalReport, Metric, SuiteResult } from "./result.js";

function fmtValue(m: Pick<Metric, "value" | "unit">): string {
  if (m.value === null) return "-";
  if (m.unit === "ratio") return m.value.toFixed(2);
  if (m.unit === "ms") return `${Math.round(m.value)} ms`;
  return Number.isInteger(m.value) ? String(m.value) : m.value.toFixed(2);
}

function cell(v: string | number | null): string {
  return v === null ? "-" : String(v).replace(/\|/g, "\\|").replace(/\n/g, " ");
}

function table(headers: string[], rows: Array<Array<string | number | null>>): string[] {
  return [
    `| ${headers.join(" | ")} |`,
    `| ${headers.map(() => "---").join(" | ")} |`,
    ...rows.map((r) => `| ${r.map(cell).join(" | ")} |`),
  ];
}

function suiteMarkdown(s: SuiteResult): string[] {
  const lines = [`## ${s.suite} (${s.kind}${s.status === "ok" ? "" : `, ${s.status}`})`, ""];
  if (s.note) lines.push(s.note, "");
  if (s.status !== "ok") return lines;
  if (s.metrics.length) {
    lines.push(
      ...table(
        ["metric", "value", "target"],
        s.metrics.map((m) => [
          m.key,
          fmtValue(m),
          m.target === undefined ? "" : fmtValue({ value: m.target, unit: m.unit }),
        ]),
      ),
      "",
    );
  }
  for (const t of s.tables) lines.push(`**${t.title}**`, "", ...table(t.headers, t.rows), "");
  if (s.findings.length) {
    const shown = s.findings.slice(0, 15);
    lines.push("Findings:", "", ...shown.map((f) => `- ${f}`));
    if (s.findings.length > shown.length) lines.push(`- ... and ${s.findings.length - shown.length} more`);
    lines.push("");
  }
  if (s.usage) {
    const u = s.usage;
    lines.push(
      `Usage: ${u.calls} calls, ${u.inputTokens + u.cacheReadTokens + u.cacheCreationTokens} input tokens (${u.cacheReadTokens} cached), ${u.outputTokens} output tokens${u.estimated ? " (estimated)" : ""}, ${(u.ms / 1000).toFixed(0)} s of model time.`,
      "",
    );
  }
  return lines;
}

export function renderMarkdown(r: EvalReport): string {
  const u = r.usage;
  const lines = [
    `# sheal eval`,
    "",
    `- Dataset: ${r.dataset.name}${r.dataset.synthetic ? " (synthetic)" : ""}`,
    `- When: ${r.createdAt}`,
    `- sheal: ${r.sheal}`,
    `- Options: ${Object.entries(r.options)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => `${k}=${Array.isArray(v) ? v.join(",") : String(v)}`)
      .join(" ")}`,
    `- Model calls: ${u.calls}, tokens in ${u.inputTokens + u.cacheReadTokens + u.cacheCreationTokens} (cached ${u.cacheReadTokens}), out ${u.outputTokens}${u.estimated ? " (estimated)" : ""}`,
    "",
    ...table(
      ["suite", "kind", "status", "headline"],
      r.suites.map((s) => [s.suite, s.kind, s.status, headline(s)]),
    ),
    "",
  ];
  if (r.failures.length) lines.push("**Failures**", "", ...r.failures.map((f) => `- ${f}`), "");
  for (const s of r.suites) lines.push(...suiteMarkdown(s));
  return lines.join("\n");
}

function headline(s: SuiteResult): string {
  if (s.status !== "ok") return s.note ?? "";
  const pick = s.metrics.filter((m) => m.target !== undefined && m.value !== null && m.value !== m.target);
  const missed = pick.length ? `${pick.length} metric(s) off target` : "all targets met";
  const first = s.metrics[0];
  return `${first ? `${first.key} ${fmtValue(first)}; ` : ""}${missed}`;
}

export function saveReport(r: EvalReport, baseDir: string): string {
  const stamp = r.createdAt.replace(/[:.]/g, "-");
  const dir = join(baseDir, stamp);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "report.json"), JSON.stringify(r, null, 2) + "\n");
  writeFileSync(join(dir, "report.md"), renderMarkdown(r) + "\n");
  return dir;
}

export function loadReport(path: string): EvalReport {
  const file = path.endsWith(".json") ? path : join(path, "report.json");
  return JSON.parse(readFileSync(file, "utf-8")) as EvalReport;
}

/** The newest report directories under baseDir, newest last. */
export function listReports(baseDir: string): string[] {
  if (!existsSync(baseDir)) return [];
  return readdirSync(baseDir)
    .filter((d) => existsSync(join(baseDir, d, "report.json")))
    .sort()
    .map((d) => join(baseDir, d));
}

function allMetrics(r: EvalReport): Map<string, Metric> {
  const m = new Map<string, Metric>();
  for (const s of r.suites) for (const x of s.metrics) m.set(x.key, x);
  return m;
}

const better = (m: Metric, delta: number) => (m.higherIsBetter === false ? delta < 0 : delta > 0);

export function compareReports(a: EvalReport, b: EvalReport): string {
  const ma = allMetrics(a);
  const mb = allMetrics(b);
  const keys = [...new Set([...ma.keys(), ...mb.keys()])].sort();
  const rows: Array<Array<string>> = [];
  for (const k of keys) {
    const x = ma.get(k);
    const y = mb.get(k);
    if (!x || !y || x.value === y.value) continue;
    const delta = x.value !== null && y.value !== null ? y.value - x.value : null;
    const mark = delta === null ? "" : better(y, delta) ? "better" : "worse";
    rows.push([k, x ? fmtValue(x) : "-", y ? fmtValue(y) : "-", delta === null ? "" : delta.toFixed(2), mark]);
  }
  const lines = [
    `# sheal eval compare`,
    "",
    `- A: ${a.createdAt} (${a.dataset.name}, ${String(a.options.backend)})`,
    `- B: ${b.createdAt} (${b.dataset.name}, ${String(b.options.backend)})`,
    `- Tokens: A ${a.usage.inputTokens + a.usage.outputTokens}, B ${b.usage.inputTokens + b.usage.outputTokens}`,
    "",
  ];
  if (rows.length === 0) lines.push("No metric changed.");
  else lines.push(...table(["metric", "A", "B", "B - A", ""], rows));
  return lines.join("\n");
}

// ── Baseline ratchet ─────────────────────────────────────────────────────

export interface Baseline {
  format: "sheal-eval-baseline/1";
  note: string;
  metrics: Record<string, number>;
}

export function baselineFrom(r: EvalReport): Baseline {
  const metrics: Record<string, number> = {};
  for (const s of r.suites) {
    if (s.kind !== "deterministic" || s.status !== "ok") continue;
    for (const m of s.metrics) if (m.value !== null) metrics[m.key] = Number(m.value.toFixed(4));
  }
  return {
    format: "sheal-eval-baseline/1",
    note: "Deterministic eval metrics on the synthetic dataset. CI fails if a change makes one worse. Refresh with: sheal eval --suite deterministic --write-baseline evals/baseline.json",
    metrics,
  };
}

/** Metrics in the report that are worse than the baseline. Metrics the run did not produce are ignored. */
export function checkBaseline(r: EvalReport, b: Baseline): string[] {
  const current = allMetrics(r);
  const out: string[] = [];
  for (const [key, base] of Object.entries(b.metrics)) {
    const m = current.get(key);
    if (!m || m.value === null) continue;
    // Baselines store 4 decimals; compare at the same precision.
    const v = Number(m.value.toFixed(4));
    const worse = m.higherIsBetter === false ? v > base + 1e-9 : v < base - 1e-9;
    if (worse) out.push(`${key}: ${fmtValue(m)} (baseline ${fmtValue({ value: base, unit: m.unit })})`);
  }
  return out;
}
