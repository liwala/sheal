/**
 * Scoring helpers: per-class precision, recall and F1 from (gold, predicted)
 * pairs, and agreement across repeated runs.
 */

export interface ClassScore {
  label: string;
  /** Gold items of this class */
  support: number;
  /** Items predicted as this class */
  predicted: number;
  tp: number;
  precision: number | null;
  recall: number | null;
  f1: number | null;
}

export interface Confusion {
  classes: string[];
  /** matrix[gold][predicted] = count */
  matrix: Record<string, Record<string, number>>;
  perClass: ClassScore[];
  accuracy: number | null;
  macroF1: number | null;
  n: number;
}

export function ratio(num: number, den: number): number | null {
  return den === 0 ? null : num / den;
}

export function f1(p: number | null, r: number | null): number | null {
  if (p === null || r === null) return null;
  return p + r === 0 ? 0 : (2 * p * r) / (p + r);
}

/** Score (gold, predicted) pairs. Classes not listed are added as they appear. */
export function confusion(pairs: Array<[string, string]>, classes: string[] = []): Confusion {
  const all = [...classes];
  for (const [g, p] of pairs) {
    if (!all.includes(g)) all.push(g);
    if (!all.includes(p)) all.push(p);
  }
  const matrix: Record<string, Record<string, number>> = {};
  for (const g of all) matrix[g] = Object.fromEntries(all.map((p) => [p, 0]));
  for (const [g, p] of pairs) matrix[g][p]++;

  const perClass = all.map((c) => {
    const tp = matrix[c][c];
    const support = all.reduce((n, p) => n + matrix[c][p], 0);
    const predicted = all.reduce((n, g) => n + matrix[g][c], 0);
    const precision = ratio(tp, predicted);
    const recall = ratio(tp, support);
    return { label: c, support, predicted, tp, precision, recall, f1: f1(precision, recall) };
  });
  const correct = all.reduce((n, c) => n + matrix[c][c], 0);
  const scored = perClass.filter((c) => c.support > 0 && c.f1 !== null);
  return {
    classes: all,
    matrix,
    perClass,
    accuracy: ratio(correct, pairs.length),
    macroF1: scored.length ? scored.reduce((n, c) => n + (c.f1 ?? 0), 0) / scored.length : null,
    n: pairs.length,
  };
}

/**
 * Agreement across runs: the share of items that got the same value in every
 * run. `runs[r][i]` is run r's value for item i.
 */
export function unanimity(runs: string[][]): number | null {
  if (runs.length < 2 || runs[0].length === 0) return null;
  const n = runs[0].length;
  let same = 0;
  for (let i = 0; i < n; i++) {
    if (runs.every((r) => r[i] === runs[0][i])) same++;
  }
  return same / n;
}

export function mean(values: Array<number | null>): number | null {
  const v = values.filter((x): x is number => x !== null);
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
}

/** Population standard deviation (null for fewer than two values). */
export function stdev(values: Array<number | null>): number | null {
  const v = values.filter((x): x is number => x !== null);
  if (v.length < 2) return null;
  const m = v.reduce((a, b) => a + b, 0) / v.length;
  return Math.sqrt(v.reduce((a, b) => a + (b - m) ** 2, 0) / v.length);
}
