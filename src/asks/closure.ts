/**
 * Read to the end: an ask is closed when something after it settles it, later
 * in the same session, in a later session of the same project, or in another
 * agent's session. Matching is by topic (references and distinctive words),
 * plus an explicit answer from her or a completion report from an agent.
 */

import { buildCorpus, tokenize, topicMatch, topicOf } from "./topic.js";
import type { Corpus, Topic } from "./topic.js";
import { classifyItem } from "./items.js";
import type { ItemClass } from "./items.js";
import { isPromise } from "./status.js";
import type { Ask } from "./loader.js";

export interface TimelineEntry {
  ts: string;
  /** "her": her own message. "assistant": an agent's reply. */
  role: "her" | "assistant";
  text: string;
  sessionId: string;
  agent: string;
  /** Written by a subagent rather than the main session. */
  subagent: boolean;
  project?: string;
  /** Filled lazily. */
  tokens?: Set<string>;
}

export type ClosureSource = "same-session" | "later-session" | "other-agent" | "gh" | "git" | "file" | "board" | "judge" | "promise";

export interface Closure {
  source: ClosureSource;
  evidence: string;
  ts?: string;
  sessionId?: string;
}

/** A sentence that reports something done. */
export const DONE =
  /\b(done|finished|completed?|published|posted|merged|opened|created|pushed|fixed|shipped|delivered|sent|scheduled|filed|added|updated|landed|closed|resolved|installed|committed|wrote|written|saved|is live|are live|went out|works now|working now|passed|built|deployed|uploaded|replied|commented|reported|picked|chose|chosen|decided|switched|in place|is in|are in|went with|ran|it worked|answered)\b/i;
/** A sentence that says it is not done yet. */
export const NOT_YET =
  /\b(still (running|working|going|in progress|waiting|open|pending)|not (yet|done|finished)|I'll|I will|when it finishes|once it finishes|in progress|haven't|hasn't|didn't|failed|blocked)\b/i;
/** Her saying it happened. */
const HER_DONE = /\b(done|did it|i did|posted|sent|merged|published|it worked|works|fixed|replied|answered|went with|i picked|i chose)\b/i;

function tokensOf(e: TimelineEntry): Set<string> {
  if (!e.tokens) e.tokens = tokenize(e.text);
  return e.tokens;
}

function sentences(text: string): string[] {
  return text.split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim()).filter(Boolean);
}

interface Window {
  text: string;
  tokens: Set<string>;
}

/** Pairs of neighbouring sentences: a match must sit close together, not be scattered over a long report. */
function windowsOf(e: TimelineEntry): Window[] {
  const cached = (e as TimelineEntry & { windows?: Window[] }).windows;
  if (cached) return cached;
  const ss = sentences(e.text);
  const ws: Window[] =
    ss.length <= 2 ? [{ text: ss.join(" "), tokens: tokensOf(e) }] : ss.slice(0, -1).map((s, i) => ({ text: `${s} ${ss[i + 1]}`, tokens: tokenize(`${s} ${ss[i + 1]}`) }));
  (e as TimelineEntry & { windows?: Window[] }).windows = ws;
  return ws;
}

/** The first window that is about the topic (and, for agents, reports it done). */
function closingWindow(e: TimelineEntry, topic: Topic, minWords: number, needDone: boolean): Window | undefined {
  for (const w of windowsOf(e)) {
    if (!topicMatch(topic, w.tokens, minWords)) continue;
    if (!needDone) return w;
    if (DONE.test(w.text) && !NOT_YET.test(w.text) && !isPromise(w.text)) return w;
  }
  return undefined;
}

function sourceOf(ask: Ask, e: TimelineEntry): ClosureSource {
  if (e.sessionId === ask.sessionId) return "same-session";
  if (e.subagent || e.agent !== ask.agent || e.sessionId.includes("/")) return "other-agent";
  return "later-session";
}

function clipOne(s: string, n = 160): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
}

/**
 * What is still open is in the end of the last reply (the question, the
 * promise); the ask itself only fills in the subject when that end is short.
 */
export function askTopic(ask: Ask, corpus?: Corpus): Topic {
  const tail = topicOf((ask.evidence ?? "").trim().slice(-400), corpus);
  if (tail.words.length >= 4) return tail;
  const own = topicOf([ask.text.slice(0, 800), ...ask.followUps].join("\n"), corpus);
  const words = [...tail.words, ...own.words.filter((w) => !tail.words.includes(w))].slice(0, 8);
  return { refs: [...new Set([...tail.refs, ...own.refs])], words };
}

export function findChatClosure(ask: Ask, timeline: TimelineEntry[], corpus?: Corpus): Closure | undefined {
  const cls: ItemClass = ask.class ?? classifyItem(ask);
  const c = corpus ?? buildCorpus(timeline.map(tokensOf));
  const topic = askTopic(ask, c);
  if (topic.refs.length === 0 && topic.words.length < 2) return undefined;

  const start = [ask.timestamp, ask.evidenceAt ?? ""].sort().pop()!;
  const evidence = (ask.evidence ?? "").trim();
  const question = cls === "blocking-decision" || cls === "offer";

  for (const e of timeline) {
    if (e.ts <= start) continue;
    if (e.text.trim() === evidence || e.text.trim() === ask.text.trim()) continue;
    // Cheap filter on the whole text first, then the close-together check.
    if (!topicMatch(topic, tokensOf(e), 2)) continue;

    if (e.role === "her") {
      // Her own words on the topic need less to match: two distinctive words, or a reference.
      const w = closingWindow(e, topic, 2, false);
      if (!w) continue;
      if (!question && !HER_DONE.test(w.text)) continue;
      return { source: sourceOf(ask, e), ts: e.ts, sessionId: e.sessionId, evidence: `she wrote at ${e.ts.slice(0, 16)}: "${clipOne(w.text)}"` };
    }
    const w = closingWindow(e, topic, 3, true);
    if (!w) continue;
    return { source: sourceOf(ask, e), ts: e.ts, sessionId: e.sessionId, evidence: `agent reported at ${e.ts.slice(0, 16)}: "${clipOne(w.text)}"` };
  }
  return undefined;
}
