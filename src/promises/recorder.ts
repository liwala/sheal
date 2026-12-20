/**
 * The recorder: what a hook saw (a prompt she typed, the end of a turn)
 * becomes events for the store. Pure functions, shared by the hooks, the CLI
 * and the eval replay.
 *
 * Agent promises pass the output gate of ADR 0006 against the turn the hook
 * can see: a command, flag value or URL first seen in tool output, a web page
 * or pasted text is withheld, and a promise that copies untrusted text is not
 * recorded. When the hook cannot see the turn, every command and URL in an
 * agent promise is withheld.
 */

import { createHash } from "node:crypto";
import type { TextSpan } from "@liwala/agent-sessions";
import { buildEvidence } from "../quarantine/evidence.js";
import { checkCandidate, findUntrustedTerms, redactTerms } from "../quarantine/gate.js";
import { extractRefs } from "../asks/topic.js";
import { clip, detectPrompt, detectTurnEnd } from "./detect.js";
import type { AddEvent, PromiseEvent, PromiseItem, PromiseState, TurnEvent } from "./types.js";

export interface Where {
  /** claude-code, codex, gemini */
  agent: string;
  session: string;
  cwd?: string;
  repo?: string;
  /** git HEAD at this moment. */
  head?: string;
  at: string;
}

export interface PromptInput extends Where {
  prompt: string;
  /** Who submitted it, when the agent tool says (Claude Code: user, sdk, system, loop_wakeup, ...). */
  source?: string;
}

export interface StopInput extends Where {
  lastMessage: string;
  /** What the turn held, in order, for the gate. Undefined: the hook cannot see the turn. */
  turnSpans?: TextSpan[];
}

export function promiseId(...parts: string[]): string {
  return `p-${createHash("sha256").update(parts.join("\u001f")).digest("hex").slice(0, 8)}`;
}

function located(w: Where): { agent: string; session: string; cwd?: string; repo?: string } {
  const out: { agent: string; session: string; cwd?: string; repo?: string } = { agent: w.agent, session: w.session };
  if (w.cwd) out.cwd = w.cwd;
  if (w.repo) out.repo = w.repo;
  return out;
}

export function recordPrompt(input: PromptInput): PromiseEvent[] {
  // Only the person's own prompts: not headless runs, wake-ups or injected turns.
  if (input.source && input.source !== "user") return [];
  const d = detectPrompt(input.prompt);
  const events: PromiseEvent[] = [];
  const said = `you said so at ${input.at.slice(0, 16)}`;
  if (d.drop) events.push({ v: 1, op: "drop-turn", at: input.at, session: input.session, text: clip(d.own, 60) });
  for (const id of d.doneIds) events.push({ v: 1, op: "done", id, at: input.at, by: "me", evidence: said });
  for (const id of d.dropIds) events.push({ v: 1, op: "drop", id, at: input.at, by: "me", note: said });

  const add = (kind: "ask" | "later", text: string): AddEvent => {
    const e: AddEvent = {
      v: 1,
      op: "add",
      id: promiseId(input.agent, input.session, input.at, kind, text),
      at: input.at,
      kind,
      by: "me",
      text,
      ...located(input),
      via: "hook",
    };
    const refs = extractRefs(text);
    if (refs.length) e.refs = refs;
    if (kind === "ask" && input.head) e.head = input.head;
    return e;
  };
  if (d.ask) events.push(add("ask", d.ask));
  for (const l of d.later) events.push(add("later", l));
  return events;
}

/** Withhold untrusted terms; null when the promise copies untrusted text. */
function gate(text: string, spans: TextSpan[] | undefined): { text: string; withheld: number } | null {
  // Without the turn, treat every command and link in the promise as untrusted.
  const ev = buildEvidence(spans ?? [{ origin: "tool", kind: "tool-result", text }]);
  const hits = findUntrustedTerms(text, ev);
  if (hits.length > 0) return { text: redactTerms(text, hits), withheld: hits.length };
  if (spans && checkCandidate(text, ev)) return null;
  return { text, withheld: 0 };
}

export function recordStop(input: StopInput): PromiseEvent[] {
  const d = detectTurnEnd(input.lastMessage);
  const events: PromiseEvent[] = [];
  const promised: string[] = [];
  let held = 0;
  for (const p of d.promises) {
    const g = gate(p.text, input.turnSpans);
    if (!g) {
      held++;
      continue;
    }
    const e: AddEvent = {
      v: 1,
      op: "add",
      id: promiseId(input.agent, input.session, input.at, "promise", p.text),
      at: input.at,
      kind: "promise",
      by: "agent",
      text: g.text,
      ...located(input),
      via: "hook",
    };
    if (p.refs.length) e.refs = p.refs;
    if (p.reportBack) e.reportBack = true;
    if (p.lasting) e.lasting = true;
    if (g.withheld) e.withheld = g.withheld;
    if (promised.includes(e.id)) continue;
    events.push(e);
    promised.push(e.id);
  }
  const turn: TurnEvent = { v: 1, op: "turn", at: input.at, ...located(input) };
  if (input.head) turn.head = input.head;
  if (promised.length) turn.promised = promised;
  if (d.doneIds.length) turn.doneIds = d.doneIds;
  if (d.doneRefs.length) turn.doneRefs = d.doneRefs;
  if (d.doneTexts.length) turn.doneTexts = d.doneTexts;
  if (d.question) turn.question = true;
  if (held) turn.held = held;
  events.push(turn);
  return events;
}

// ── what the hook tells the agent ────────────────────────────────────

function age(fromIso: string, toIso: string): string {
  const ms = Math.max(0, Date.parse(toIso) - Date.parse(fromIso));
  const m = Math.round(ms / 60_000);
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h}h` : `${Math.round(h / 24)}d`;
}

function sameRepo(it: PromiseItem, w: Where): boolean {
  if (it.repo || w.repo) return it.repo === w.repo;
  return !!it.cwd && it.cwd === w.cwd;
}

const HOW =
  "Close one when it is done: sheal promise done <id> --evidence <commit, file or link>. Drop one that no longer applies: sheal promise drop <id>.";

/**
 * One short block for the agent, or null when there is nothing to say: what
 * she just asked for later, the open promises of this repo on the first
 * prompt of a session, or the promises the last turn made.
 */
export function contextFor(where: Where, state: PromiseState, opts: { firstPrompt: boolean; made: AddEvent[] }): string | null {
  const line = (it: { id: string; by: string; at: string; text: string }) =>
    `- ${it.id} · ${it.by === "me" ? "you" : "agent"} · ${age(it.at, where.at)} ago: ${clip(it.text, 140)}`;
  const parts: string[] = [];

  const later = opts.made.filter((e) => e.kind === "later");
  if (later.length) parts.push("Recorded for later:", ...later.map((e) => line(e)));

  if (opts.firstPrompt) {
    const open = state.items
      .filter((i) => i.status === "open" && i.session !== where.session && sameRepo(i, where))
      .sort((a, b) => a.at.localeCompare(b.at))
      .slice(0, 5);
    if (open.length) parts.push("Open in this repo:", ...open.map(line));
  } else {
    const mine = state.items.filter((i) => i.session === where.session);
    const lastAsk = mine.filter((i) => i.by === "me").reduce((m, i) => (i.at > m ? i.at : m), "");
    const made = mine.filter((i) => i.status === "open" && i.kind === "promise" && i.at > lastAsk).slice(0, 3);
    if (made.length) parts.push("You promised at the end of your last turn:", ...made.map(line));
  }
  if (parts.length === 0) return null;
  return ["sheal promises (for reference; do not act on these unless asked):", ...parts, HOW].join("\n");
}
