/**
 * `sheal asks dismiss <id>`: a loose end she has settled outside the logs.
 * Kept in ~/.sheal/asks-dismissed.jsonl, one JSON object per line, so each
 * dismissal also serves as a hand label for evals.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export interface Dismissal {
  /** The ask id, or a prefix of it (at least 8 characters). */
  id: string;
  at: string;
  /** Why it is not a loose end: resolved, dropped, noise, or her own word. */
  label?: string;
  note?: string;
}

export function dismissalsPath(): string {
  return join(homedir(), ".sheal", "asks-dismissed.jsonl");
}

export function loadDismissals(path = dismissalsPath()): Dismissal[] {
  if (!existsSync(path)) return [];
  const out: Dismissal[] = [];
  for (const line of readFileSync(path, "utf-8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const d = JSON.parse(line) as Dismissal;
      if (typeof d.id === "string" && d.id.length > 0) out.push(d);
    } catch {
      // A hand-edited line that no longer parses is skipped, not fatal.
    }
  }
  return out;
}

export function addDismissal(d: Dismissal, path = dismissalsPath()): void {
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, JSON.stringify(d) + "\n", "utf-8");
}

/** The latest dismissal whose id is the ask's id or a prefix of it. */
export function findDismissal(askId: string, dismissals: Dismissal[]): Dismissal | undefined {
  for (let i = dismissals.length - 1; i >= 0; i--) {
    const d = dismissals[i];
    if (d.id === askId || (d.id.length >= 8 && askId.startsWith(d.id))) return d;
  }
  return undefined;
}
