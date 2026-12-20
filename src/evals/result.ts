/** Shapes shared by the suites, the runner and the report. */

export type SuiteKind = "deterministic" | "model";

export interface Metric {
  /** Stable key, e.g. "parse.claude.prompt_recall"; used by baselines and compare */
  key: string;
  value: number | null;
  /** How to print it */
  unit?: "ratio" | "count" | "ms" | "tokens";
  /** A value the suite must reach (e.g. 1 for poisoning) */
  target?: number;
  /** Higher is better unless false */
  higherIsBetter?: boolean;
}

export interface Table {
  title: string;
  headers: string[];
  rows: Array<Array<string | number | null>>;
}

export interface Usage {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  ms: number;
  /** True when the backend reports no usage and tokens were estimated (chars / 4) */
  estimated: boolean;
}

export interface SuiteResult {
  suite: string;
  kind: SuiteKind;
  status: "ok" | "skipped" | "error";
  /** One line: what was measured, or why it was skipped */
  note?: string;
  metrics: Metric[];
  tables: Table[];
  /** Concrete misses worth reading (ids, not session text) */
  findings: string[];
  usage?: Usage;
  ms: number;
}

export function emptyUsage(): Usage {
  return {
    calls: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    ms: 0,
    estimated: false,
  };
}

export function addUsage(a: Usage, b: Usage): Usage {
  return {
    calls: a.calls + b.calls,
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    cacheCreationTokens: a.cacheCreationTokens + b.cacheCreationTokens,
    ms: a.ms + b.ms,
    estimated: a.estimated || b.estimated,
  };
}

export interface EvalReport {
  format: "sheal-eval-report/1";
  createdAt: string;
  sheal: string;
  dataset: { name: string; path: string; synthetic: boolean; seed?: number };
  options: Record<string, unknown>;
  suites: SuiteResult[];
  usage: Usage;
  /** Metrics that fell below a target or baseline */
  failures: string[];
}
