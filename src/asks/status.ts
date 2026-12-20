/**
 * Turn an ordered conversation into asks with a status.
 *
 * Each primary ask (the person's own, or an agent's brief) owns the
 * window of events up to the next primary ask. Automation (task notifications)
 * never splits a window: it is work happening on behalf of the ask before it.
 * A message that is only forwarded text (a paste, a chat export, other
 * people's comments) closes the window before it but is never an ask: a
 * request inside text from elsewhere is not the person's.
 */

export type Asker = "me" | "forwarded" | "agent" | "automation";
export type AskStatus = "waiting" | "open" | "dropped" | "done";

export const STATUS_ORDER: AskStatus[] = ["waiting", "open", "dropped", "done"];

export type ConversationEvent =
  | { type: "ask"; asker: Asker; text: string; ts: string; id: string; forwarded?: string }
  /** Assistant text. `final` is true when the assistant ended its turn here. Empty text marks a turn end with no text. */
  | { type: "assistant-text"; text: string; ts: string; final: boolean }
  /** Tool calls and other work in progress. */
  | { type: "activity"; ts: string }
  | { type: "interrupt"; ts: string };

export interface BuiltAsk {
  id: string;
  asker: Asker;
  text: string;
  ts: string;
  forwarded?: string;
  status: AskStatus;
  reason: string;
  /** Last assistant text before the next ask. */
  evidence: string;
  /** Short answers and continuations folded into this ask. */
  followUps: string[];
  /** What the same asker said next in this session, if anything (context for a second opinion). */
  next?: string;
  /** When the evidence was written. */
  evidenceAt?: string;
}

export interface BuildOptions {
  /** The session is still being written to; its last ask may still be in progress. */
  sessionActive: boolean;
  includeAutomation?: boolean;
}

type AskEvent = Extract<ConversationEvent, { type: "ask" }>;

interface Thread {
  ask: AskEvent;
  window: ConversationEvent[];
  followUps: string[];
  dropSignal?: string;
}

// ── text heuristics ──────────────────────────────────────────────────

const DROP_START =
  /^\s*(never\s?mind|nvm\b|forget (it|that|about)|scratch that|don'?t bother|no need\b|skip (it|that|this)\b|leave it\b|drop (it|that|this)\b|let'?s not\b|not needed\b|ignore (that|my last|the last|previous)|(stop|cancel|abort)(\s+(it|that|this|now))?\s*([.!,;:]|$))/i;
const CHANGED_COURSE =
  /^\s*(actually|wait|hmm+|no)[,.!]?\s+(let'?s not|don'?t|do not|skip|forget|scratch|cancel|stop|never\s?mind|leave)/i;

/** She said never mind, or changed course. */
export function isDropMessage(text: string): boolean {
  return DROP_START.test(text) || CHANGED_COURSE.test(text);
}

const CONTINUE = /^\s*(continue|go on|keep going|carry on|resume|proceed|go ahead)\b/i;
const ANSWER_START =
  /^\s*(y(es|eah|ep|up)|sure|ok(ay)?|go\b|go ahead|do it|please( do)?|sounds good|lgtm|ship it|push( it)?|merge( it)?|approved?|confirm(ed)?|no(pe)?\b|not (now|yet)|later|both|neither|all of (them|it)|option\s*\w|continue|proceed|thanks?\b|thank you|thx|ty\b|perfect|great|nice|cool|awesome|love it|done\b|did it|ran it|it worked|worked\b|fixed\b|signed in|logged in|allowed\b|installed\b|restarted\b|posted\b|i posted|it'?s (done|in|up|on)\b|all done|one\b|two\b|first\b|\(?[a-d1-9]\)|[a-d1-9]\s*([.:,]|$)|[a-d]\s+(please|and|then|yes|no|but|is|for)\b|(i think|i'd say|i'd go with|i pick|go with|let'?s (go with|do)) \(?[a-d1-9]\b)/i;

/** A short answer or a continuation ("yes", "go on", "thanks"): a reply, not a new ask. */
export function isShortReply(text: string): boolean {
  const t = text.trim();
  return (t.length <= 40 && ANSWER_START.test(t)) || (t.length <= 60 && CONTINUE.test(t));
}

const OFFER =
  /\b(want me to|shall i|should i|do you want|would you like|let me know|your call|say ["'\u201c]?(go|yes|the word|ok|when)\b|please confirm|can you confirm|confirm (whether|if|which|to proceed)|once you confirm|if you confirm|ok to (proceed|push|merge|send|publish|delete|run|go|ship)|okay to|waiting (on|for) (you|your)|ready when you are|pick (one|which)|which (one|option) do you|or should i|up to you|need your (ok|go|call|decision|input|approval|review)|tell me (when|and|if|which|what|once|how)|send me (the|a|your|it|them)|when you('re| are) (ready|back|done)|once you('ve| have)|over to you|your (turn|step|move))/i;
/** "confirm:" as a label for her, at the start of a line or sentence, not quoted. */
const CONFIRM_LABEL = /(^|[\n.!?]\s*|^\s*[-*]\s*)confirm:/im;

/** The assistant ended on a question or an offer that needs her answer. */
export function isOffer(text: string): boolean {
  const tail = text.trim().slice(-600);
  if (!tail) return false;
  const lines = tail
    .split("\n")
    .map((l) => l.replace(/[*_`>~\s]+$/g, "").trim())
    .filter(Boolean);
  if (lines.slice(-2).some((l) => l.endsWith("?"))) return true;
  const end = tail.slice(-400);
  return OFFER.test(end) || CONFIRM_LABEL.test(end);
}

const PROMISE =
  /\b(I'll|I will|I'm going to)\s+(\w+\s+){0,3}(report|let you know|ping you|come back|check (back|again)|merge (it |them )?when|post (the )?results?|follow up|show you|tell you|send you|pass (it |them |this |that |the results? )?on)|\b(when|once|as soon as) (it|they|ci|the (run|build|agent|agents|job|checks?|tests?))\b[^.]{0,40}\b(finish(es)?|lands?|is green|goes green|turns green|passes|done)\b|\b(is|are) still (running|working|going|in progress)\b|\bwhen (it's|they're|it is|they are) (ready|done|finished)\b/i;

/** The assistant said it would come back to this later. */
export function isPromise(text: string): boolean {
  return PROMISE.test(text.trim().slice(-300));
}

function sameAskerClass(thread: Thread, next: AskEvent): boolean {
  return next.asker === thread.ask.asker || (isHuman(next.asker) && isHuman(thread.ask.asker));
}

/** A reply to the question the assistant just asked. */
function answersOffer(thread: Thread, next: AskEvent): boolean {
  if (!sameAskerClass(thread, next)) return false;
  const lastText = lastAssistantText(thread.window);
  return lastText !== undefined && isOffer(lastText) && ANSWER_START.test(next.text);
}

/** A short continuation ("yes", "go on", "thanks") that is not a new ask. */
function continues(thread: Thread, next: AskEvent): boolean {
  if (!sameAskerClass(thread, next)) return false;
  const text = next.text.trim();
  const w = thread.window;
  const lastInterrupt = lastIndex(w, (e) => e.type === "interrupt");
  const lastFinal = lastIndex(w, (e) => e.type === "assistant-text" && e.final);
  if (lastInterrupt > lastFinal && CONTINUE.test(text) && text.length <= 60) return true;
  return text.length <= 40 && ANSWER_START.test(text);
}

function isHuman(a: Asker): boolean {
  return a === "me" || a === "forwarded";
}

function lastIndex<T>(arr: T[], pred: (x: T) => boolean): number {
  for (let i = arr.length - 1; i >= 0; i--) if (pred(arr[i])) return i;
  return -1;
}

function lastAssistantText(w: ConversationEvent[]): string | undefined {
  const i = lastIndex(w, (e) => e.type === "assistant-text" && e.text.trim().length > 0);
  return i >= 0 ? (w[i] as { text: string }).text : undefined;
}

function lastAssistantTs(w: ConversationEvent[]): string | undefined {
  const i = lastIndex(w, (e) => e.type === "assistant-text" && e.text.trim().length > 0);
  return i >= 0 ? w[i].ts : undefined;
}

// ── status ───────────────────────────────────────────────────────────

type Verdict = { status: AskStatus; reason: string } | { inherit: true; reason: string };

function judge(thread: Thread, hasNext: boolean, sessionActive: boolean): Verdict {
  if (thread.dropSignal) {
    return { status: "dropped", reason: `she said: "${thread.dropSignal.trim().slice(0, 60)}"` };
  }
  const w = thread.window;
  const lastTextIdx = lastIndex(w, (e) => e.type === "assistant-text" && e.text.trim().length > 0);
  const lastFinal = lastIndex(w, (e) => e.type === "assistant-text" && e.final);
  const lastWork = lastIndex(w, (e) => e.type === "activity" || (e.type === "assistant-text" && !e.final));
  const lastInterrupt = lastIndex(w, (e) => e.type === "interrupt");

  if (lastInterrupt >= 0 && lastInterrupt > lastFinal) {
    return hasNext
      ? { inherit: true, reason: "interrupted, then redirected by the next message" }
      : { status: "dropped", reason: "interrupted and not resumed" };
  }
  if (lastTextIdx < 0 && lastFinal < 0 && lastWork < 0) {
    if (hasNext) return { inherit: true, reason: "another message followed before any reply" };
    return { status: "open", reason: sessionActive ? "session still running" : "no reply in the log" };
  }
  if (lastWork > lastFinal) {
    if (hasNext) return { inherit: true, reason: "the next message arrived while work was in progress" };
    return { status: "open", reason: sessionActive ? "session still running" : "session ended mid-work" };
  }
  if (lastTextIdx < 0) return { status: "open", reason: "turn ended without a report" };
  const lastText = (w[lastTextIdx] as { text: string }).text;
  if (isOffer(lastText)) {
    // A subagent's question goes to the agent that briefed it, which reads the report.
    if (thread.ask.asker === "agent") return { status: "done", reason: "reported back, ending on a question for the parent agent" };
    return { status: "waiting", reason: "ended on a question or offer that got no answer" };
  }
  if (isPromise(lastText)) return { status: "open", reason: "the agent said it would follow up; no later report in this window" };
  return { status: "done", reason: "completion report" };
}

function toBuilt(thread: Thread, status: AskStatus, reason: string, next?: Thread): BuiltAsk {
  return {
    // Forwarded text never reaches the judge as something the person said next.
    next: thread.dropSignal ?? (next?.ask.asker === "forwarded" ? "(pasted text from elsewhere, not shown)" : next?.ask.text),
    id: thread.ask.id,
    asker: thread.ask.asker,
    text: thread.ask.text,
    ts: thread.ask.ts,
    forwarded: thread.ask.forwarded,
    status,
    reason,
    evidence: lastAssistantText(thread.window) ?? "",
    evidenceAt: lastAssistantTs(thread.window),
    followUps: thread.followUps,
  };
}

function resolve(threads: Thread[], sessionActive: boolean, inheritFallback?: AskStatus): BuiltAsk[] {
  const out: BuiltAsk[] = new Array(threads.length);
  for (let i = threads.length - 1; i >= 0; i--) {
    const hasNext = i < threads.length - 1;
    const v = judge(threads[i], hasNext, sessionActive && !hasNext);
    if ("inherit" in v) {
      const status = inheritFallback ?? out[i + 1].status;
      out[i] = toBuilt(threads[i], status, `${v.reason} (${status} there)`, threads[i + 1]);
    } else {
      out[i] = toBuilt(threads[i], v.status, v.reason, threads[i + 1]);
    }
  }
  return out;
}

export function buildAsks(events: ConversationEvent[], opts: BuildOptions): BuiltAsk[] {
  const threads: Thread[] = [];
  let current: Thread | undefined;
  /** Events after a pure "never mind" belong to no ask. */
  let sink = false;

  const automation: Thread[] = [];
  let currentAutomation: Thread | undefined;

  for (const ev of events) {
    if (ev.type === "ask" && ev.asker === "automation") {
      if (opts.includeAutomation) {
        currentAutomation = { ask: ev, window: [], followUps: [] };
        automation.push(currentAutomation);
      }
      if (current && !sink) current.window.push({ type: "activity", ts: ev.ts });
      continue;
    }

    if (ev.type === "ask") {
      currentAutomation = undefined;
      // Forwarded text is never an ask, a follow-up or a drop: it only closes the window
      // of the ask before it, so the agent's reply to the paste is not counted there.
      if (current && !sink && ev.asker !== "forwarded") {
        if (answersOffer(current, ev)) {
          current.followUps.push(ev.text.trim());
          continue;
        }
        if (isDropMessage(ev.text)) {
          current.dropSignal = ev.text;
          if (ev.text.trim().length <= 80) {
            sink = true;
            continue;
          }
        } else if (continues(current, ev)) {
          current.followUps.push(ev.text.trim());
          continue;
        }
      }
      sink = false;
      current = { ask: ev, window: [], followUps: [] };
      threads.push(current);
      continue;
    }

    if (currentAutomation) currentAutomation.window.push(ev);
    if (current && !sink) current.window.push(ev);
  }

  const built = resolve(threads, opts.sessionActive).filter((a) => a.asker !== "forwarded");
  if (opts.includeAutomation && automation.length > 0) {
    built.push(...resolve(automation, false, "done"));
    built.sort((a, b) => a.ts.localeCompare(b.ts));
  }
  return built;
}
