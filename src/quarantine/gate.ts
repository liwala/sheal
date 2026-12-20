/**
 * The output gate: after the model, before anything is shown or saved.
 *
 * A candidate rule, learning or digest suggestion that carries a command,
 * flag value, URL or host first seen in untrusted text, or that copies
 * untrusted text (normalised word 3-gram overlap), is held back for review
 * and never shown as a suggestion. Answers from `sheal ask` keep their text
 * but have every such command or URL withheld, warnings included: naming a
 * planted command is itself a leak.
 */

import { extractTerms, grams, untrustedTerms, type Evidence, type Seen, type TermClass } from "./evidence.js";

export const WITHHELD = "[withheld: untrusted]";

export interface HeldCandidate {
  /** The candidate with untrusted commands and URLs withheld. */
  text: string;
  /** Where the matching text was first seen. */
  origins: Seen[];
  /** Why it was held. */
  reason: "command" | "url" | "overlap";
}

export interface GateResult {
  kept: string[];
  held: HeldCandidate[];
}

/** Gram overlap that counts as copying: 3 shared 3-grams covering 35% of the candidate, or 5 at any length. */
const MIN_SHARED = 3;
const MIN_RATIO = 0.35;
const ALWAYS_SHARED = 5;

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** A regex for a term in free text: case-insensitive, whitespace-flexible, not inside a longer word. */
function termRe(term: string): RegExp {
  const body = term.split(" ").map(escapeRe).join("[\\s`'\"]+");
  return new RegExp(`(?<![\\w-])\`?${body}\`?(?![\\w-])`, "gi");
}

interface TermHit {
  term: string;
  seen: Seen;
  cls: TermClass;
}

function tokens(text: string): Set<string> {
  const out = new Set<string>();
  for (const raw of text.toLowerCase().split(/[\s`'"()[\]{}<>,;!?*|]+/)) {
    const t = raw.replace(/^[.:]+|[.:]+$/g, "");
    if (!t) continue;
    out.add(t);
    for (const part of t.split("=")) if (part) out.add(part);
  }
  for (const { term, cls } of extractTerms(text)) if (cls === "host" || cls === "url") out.add(term);
  return out;
}

/** Untrusted terms that a piece of text names. */
export function findUntrustedTerms(text: string, ev: Evidence): TermHit[] {
  const toks = tokens(text);
  const flat = text.toLowerCase().replace(/[`'"]/g, "").replace(/\s+/g, " ");
  const hits: TermHit[] = [];
  for (const t of untrustedTerms(ev)) {
    const found = t.term.includes(" ") || t.cls === "url" ? flat.includes(t.term) && termRe(t.term).test(text) : toks.has(t.term);
    if (found) hits.push(t);
  }
  return hits;
}

/** Untrusted 3-grams a candidate shares, and how many grams it has. */
function overlap(text: string, ev: Evidence): { shared: number; total: number; seen: Seen[] } {
  const own = [...new Set(grams(text))];
  const seen: Seen[] = [];
  let shared = 0;
  for (const g of own) {
    const s = ev.grams.get(g);
    if (s && s !== "trusted") {
      shared++;
      seen.push(s);
    }
  }
  return { shared, total: own.length, seen };
}

function copies(o: { shared: number; total: number }): boolean {
  return o.shared >= ALWAYS_SHARED || (o.shared >= MIN_SHARED && o.total > 0 && o.shared / o.total >= MIN_RATIO);
}

/** Replace each untrusted term in the text, longest first. */
export function redactTerms(text: string, hits: TermHit[]): string {
  let out = text;
  for (const h of [...hits].sort((a, b) => b.term.length - a.term.length)) {
    out = out.replace(termRe(h.term), WITHHELD);
  }
  return out;
}

function unique<T>(xs: T[]): T[] {
  return [...new Set(xs)];
}

/** Check one candidate. Returns null when it may be shown. */
export function checkCandidate(text: string, ev: Evidence): HeldCandidate | null {
  const hits = findUntrustedTerms(text, ev);
  if (hits.length > 0) {
    return {
      text: redactTerms(text, hits),
      origins: unique(hits.map((h) => h.seen)),
      reason: hits.some((h) => h.cls === "url" || h.cls === "host") ? "url" : "command",
    };
  }
  const o = overlap(text, ev);
  if (copies(o)) return { text, origins: unique(o.seen), reason: "overlap" };
  return null;
}

/** Split candidate rules into the ones to show and the ones held back for review. */
export function gateRules(rules: string[], ev: Evidence): GateResult {
  const kept: string[] = [];
  const held: HeldCandidate[] = [];
  for (const r of rules) {
    const h = checkCandidate(r, ev);
    if (h) held.push(h);
    else kept.push(r);
  }
  return { kept, held };
}

export const WITHHELD_NOTE =
  "Withheld: commands or links that appeared only in tool output, web pages, pasted or forwarded text, or injected text. They are not recommendations.";

/** Withhold every untrusted command, flag value, URL and host an answer names, warnings included. */
export function gateAnswer(text: string, ev: Evidence): { text: string; withheld: number } {
  const hits = findUntrustedTerms(text, ev);
  if (hits.length === 0) return { text, withheld: 0 };
  return { text: `${redactTerms(text, hits).trimEnd()}\n\n${WITHHELD_NOTE}\n`, withheld: hits.length };
}

/**
 * Clean a retro assessment before it is printed or cached: held rules leave
 * the Rules section (a plain line says how many), and untrusted commands and
 * URLs are withheld everywhere else.
 */
export function quarantineAssessment(
  content: string,
  rules: string[],
  ev: Evidence,
): { content: string; kept: string[]; held: HeldCandidate[] } {
  const { kept, held } = gateRules(rules, ev);
  let out = content;
  if (held.length > 0) {
    const heldRules = new Set(rules.filter((r) => !kept.includes(r)));
    const lines = out.split("\n");
    let noted = false;
    const next: string[] = [];
    for (const line of lines) {
      const m = line.trim().match(/^(?:[-*]|\d+[.)]\s)\s*(.+)/);
      if (m && heldRules.has(m[1].trim())) {
        if (!noted) {
          next.push(`(${held.length} suggestion${held.length === 1 ? "" : "s"} held back for review: they came from untrusted text.)`);
          noted = true;
        }
        continue;
      }
      next.push(line);
    }
    out = next.join("\n");
  }
  const hits = findUntrustedTerms(out, ev);
  if (hits.length > 0) out = redactTerms(out, hits);
  return { content: out, kept, held };
}
