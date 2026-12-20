/**
 * Precision first. An ask is a loose end only on two signals: the rules say
 * it is open (a promise, a commitment or a blocking decision), and nothing in
 * the chat or the world closes it. Offers expire quietly. The list is ranked
 * by class and capped.
 */

import { buildCorpus, tokenize } from "./topic.js";
import type { Corpus } from "./topic.js";
import { CLASS_RANK, LOOSE_END_CLASSES, classifyItem } from "./items.js";
import { findChatClosure } from "./closure.js";
import type { TimelineEntry } from "./closure.js";
import { WorldCache, runWorldChecks } from "./world.js";
import type { WorldOptions } from "./world.js";
import { findDismissal } from "./dismiss.js";
import type { Dismissal } from "./dismiss.js";
import type { Ask } from "./loader.js";

export interface RefineOptions {
  /** End of the window: offers older than the expiry, counted from here, are dropped. */
  until: Date;
  world?: WorldOptions | false;
  /** Length of the loose-end list; null for all of it. */
  cap?: number | null;
  dismissals?: Dismissal[];
  offerExpiryDays?: number;
}

export interface RefineResult {
  asks: Ask[];
  /** Ranked, capped. */
  looseEnds: Ask[];
  /** Before the cap. */
  looseEndsTotal: number;
}

export const DEFAULT_CAP = 10;
const DAY = 86_400_000;

function isHuman(a: Ask): boolean {
  return a.asker === "me" || a.asker === "forwarded";
}

export function refineAsks(asks: Ask[], timeline: TimelineEntry[], opts: RefineOptions): RefineResult {
  const expiry = (opts.offerExpiryDays ?? 3) * DAY;
  const until = opts.until.getTime();
  const cap = opts.cap === undefined ? DEFAULT_CAP : opts.cap;
  const cache = new WorldCache();

  const sorted = [...timeline].sort((a, b) => a.ts.localeCompare(b.ts));
  for (const e of sorted) if (!e.tokens) e.tokens = tokenize(e.text);
  const byProject = new Map<string, { entries: TimelineEntry[]; corpus: Corpus }>();
  const forProject = (project: string) => {
    let p = byProject.get(project);
    if (!p) {
      const entries = sorted.filter((e) => e.project === undefined || e.project === project);
      p = { entries, corpus: buildCorpus(entries.map((e) => e.tokens!)) };
      byProject.set(project, p);
    }
    return p;
  };

  const out = asks.map((original) => {
    const a: Ask = { ...original, windowStatus: original.windowStatus ?? original.status };
    a.class = classifyItem(a);

    if (a.class === "offer" && a.status === "waiting" && until - Date.parse(a.timestamp) > expiry) {
      a.status = "dropped";
      a.reason = `dropped quietly: an offer with no answer for ${Math.round(expiry / DAY)} days`;
    }

    const openByRules =
      LOOSE_END_CLASSES.includes(a.class) &&
      a.status !== "dropped" &&
      (a.status === "waiting" || a.status === "open" || a.class === "third-party-promise");

    if (openByRules && isHuman(a)) {
      const p = forProject(a.project);
      let closure = findChatClosure(a, p.entries, p.corpus);
      if (!closure && opts.world) {
        const r = runWorldChecks(a, opts.world, cache);
        if (r.checks.length > 0) a.checks = r.checks;
        closure = r.closure;
      }
      if (closure) {
        a.closure = closure;
        a.status = "done";
        a.reason = `closed later (${closure.source}): ${closure.evidence}`;
      } else if (a.status === "done") {
        a.status = "open";
        a.reason = "promised to someone else; no sign yet that it happened";
      }
    }

    const dismissed = opts.dismissals ? findDismissal(a.id, opts.dismissals) : undefined;
    if (dismissed) a.dismissed = { at: dismissed.at, label: dismissed.label, note: dismissed.note };

    a.looseEnd = openByRules && isHuman(a) && !a.closure && !dismissed;
    return a;
  });

  return { asks: out, ...rankLooseEnds(out, cap) };
}

/** Rank the loose ends by class (promises to others first), oldest first within a class, and cap the list. */
export function rankLooseEnds(asks: Ask[], cap: number | null = DEFAULT_CAP): Pick<RefineResult, "looseEnds" | "looseEndsTotal"> {
  for (const a of asks) delete a.rank;
  const loose = asks
    .filter((a) => a.looseEnd)
    .sort((x, y) => CLASS_RANK[x.class ?? "none"] - CLASS_RANK[y.class ?? "none"] || x.timestamp.localeCompare(y.timestamp));
  const shown = cap === null ? loose : loose.slice(0, cap);
  shown.forEach((a, i) => (a.rank = i + 1));
  return { looseEnds: shown, looseEndsTotal: loose.length };
}
