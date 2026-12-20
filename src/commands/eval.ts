/**
 * sheal eval: score sheal on labelled sessions (synthetic by default).
 * See EVALS.md for the suites, the labels format and how to read the numbers.
 */

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import chalk from "chalk";
import { BACKENDS, type BackendName } from "../evals/backends.js";
import { generateDataset, DEFAULT_SEED } from "../evals/generator/index.js";
import type { MatchMode } from "../evals/judge.js";
import {
  baselineFrom,
  checkBaseline,
  compareReports,
  listReports,
  loadReport,
  renderMarkdown,
  saveReport,
  type Baseline,
} from "../evals/report.js";
import { resolveSuites, runEvals } from "../evals/runner.js";

export interface EvalOptions {
  suite: string;
  data?: string;
  seed?: string;
  agent: string;
  runs: string;
  match: string;
  maxCalls: string;
  concurrency: string;
  asksFrom?: string;
  asksRerun?: string;
  baseline?: string;
  writeBaseline?: string;
  format: string;
  out?: string;
  save: boolean;
  projectRoot: string;
  version: string;
}

function int(v: string, name: string, min: number): number {
  const n = Number.parseInt(v, 10);
  if (!Number.isFinite(n) || n < min) throw new Error(`--${name} must be a number >= ${min}`);
  return n;
}

export async function runEval(opts: EvalOptions): Promise<void> {
  if (!BACKENDS.includes(opts.agent as BackendName)) {
    throw new Error(`--agent must be one of ${BACKENDS.join(", ")}`);
  }
  if (opts.match !== "judge" && opts.match !== "keyword") throw new Error("--match must be judge or keyword");
  const suites = resolveSuites(opts.suite);
  const report = await runEvals({
    data: opts.data,
    seed: opts.seed ? int(opts.seed, "seed", 0) : undefined,
    suites,
    backend: opts.agent as BackendName,
    runs: int(opts.runs, "runs", 1),
    match: opts.match as MatchMode,
    maxCalls: int(opts.maxCalls, "max-calls", 0),
    concurrency: int(opts.concurrency, "concurrency", 1),
    asksFrom: opts.asksFrom ? resolve(opts.asksFrom) : undefined,
    asksRerun: opts.asksRerun ? resolve(opts.asksRerun) : undefined,
    version: opts.version,
    log: (m) => process.stderr.write(chalk.gray(`${m}\n`)),
  });

  if (opts.save) {
    const dir = saveReport(report, opts.out ? resolve(opts.out) : join(opts.projectRoot, ".sheal", "evals"));
    process.stderr.write(chalk.gray(`saved ${dir}\n`));
  }
  if (opts.format === "json") process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  else process.stdout.write(renderMarkdown(report) + "\n");

  if (opts.writeBaseline) {
    const path = resolve(opts.writeBaseline);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(baselineFrom(report), null, 2) + "\n");
    process.stderr.write(chalk.gray(`wrote baseline ${path}\n`));
  }
  let failed = report.failures.length > 0;
  if (opts.baseline) {
    const base = JSON.parse(readFileSync(resolve(opts.baseline), "utf-8")) as Baseline;
    const worse = checkBaseline(report, base);
    if (worse.length) {
      failed = true;
      process.stderr.write(chalk.red(`\nWorse than ${opts.baseline}:\n${worse.map((w) => `  ${w}`).join("\n")}\n`));
    } else {
      process.stderr.write(chalk.green(`\nNo metric worse than ${opts.baseline}.\n`));
    }
  }
  const errored = report.suites.filter((s) => s.status === "error");
  if (errored.length) {
    failed = true;
    process.stderr.write(
      chalk.red(`\nSuites that errored: ${errored.map((s) => `${s.suite} (${s.note})`).join("; ")}\n`),
    );
  }
  if (failed) process.exitCode = 1;
}

export function runEvalGenerate(opts: { out: string; seed?: string }): void {
  const manifest = generateDataset({
    outDir: resolve(opts.out),
    seed: opts.seed ? int(opts.seed, "seed", 0) : DEFAULT_SEED,
  });
  console.log(`Wrote ${manifest.name} to ${resolve(opts.out)} (project ${manifest.project}).`);
}

export function runEvalCompare(opts: { a?: string; b?: string; projectRoot: string; dir?: string }): void {
  let a = opts.a;
  let b = opts.b;
  if (!a || !b) {
    const reports = listReports(opts.dir ? resolve(opts.dir) : join(opts.projectRoot, ".sheal", "evals"));
    if (!a && !b) [a, b] = reports.slice(-2);
    else if (!b) b = reports[reports.length - 1];
  }
  if (!a || !b) throw new Error("need two reports: sheal eval compare <a> <b>, or two runs under .sheal/evals/");
  console.log(compareReports(loadReport(a), loadReport(b)));
}
