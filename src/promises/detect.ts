/**
 * What a prompt she typed and an agent's final message promise. Pure text
 * rules, cheap enough for a hook: no model, no I/O.
 *
 * Her prompt: only her own words count (the shared provenance split removes
 * pasted, quoted and forwarded text and lines addressed to AI agents). The
 * prompt is the ask for this turn; a sentence meant for after this turn
 * (a time, an outside event, "remind me", "don't forget", "TODO") is also a
 * later item. Sequencing inside the turn ("after this, ...") is not.
 *
 * The agent's final message: first-person commitments about the future
 * ("I'll X once Y", "I'll report back", "Next step: I'll ...", a follow-up to
 * someone else). Questions and offers are never promises.
 */

import { classifyUserText, ownText } from "@liwala/agent-sessions";
import { DONE, NOT_YET } from "../asks/closure.js";
import { isThirdPartyPromise } from "../asks/items.js";
import { redactSecrets } from "../asks/redact.js";
import { isDropMessage, isOffer, isPromise, isShortReply } from "../asks/status.js";
import { extractRefs } from "../asks/topic.js";

export const MAX_TEXT = 300;
const PROMISE_ID = /\bp-[0-9a-f]{8}\b/g;

export interface PromptDetection {
  /** Her own words in the prompt. */
  own: string;
  /** The ask for this turn, when the prompt asks for something now. */
  ask?: string;
  /** Sentences meant for after this turn. */
  later: string[];
  /** She said never mind. */
  drop: boolean;
  doneIds: string[];
  dropIds: string[];
}

export interface AgentPromise {
  text: string;
  refs: string[];
  reportBack?: boolean;
  /** For later, to someone else or about a reference: it outlives the next turn. */
  lasting?: boolean;
}

export interface TurnEndDetection {
  promises: AgentPromise[];
  doneIds: string[];
  doneRefs: string[];
  /** Sentences that report work done, to match against earlier promises. */
  doneTexts: string[];
  /** Ended on a question or an offer. */
  question: boolean;
}

export function clip(text: string, n = MAX_TEXT): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
}

function normalize(text: string): string {
  return text.replace(/[‘’]/g, "'");
}

function sentences(text: string): string[] {
  return text
    .split(/\n+|(?<=[.!?])\s+(?=[A-Z0-9"'(`#*-])/)
    .map((s) => s.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, "").trim())
    .filter(Boolean);
}

// ── her prompt ───────────────────────────────────────────────────────

const DAYS = "monday|tuesday|wednesday|thursday|friday|saturday|sunday";
const TIME_LATER = new RegExp(
  String.raw`\b(?:tomorrow|tonight|later (?:today|tonight|this week|on)|next (?:week|month|time|session|sprint|${DAYS})|on (?:${DAYS})|` +
    String.raw`before (?:${DAYS}|the (?:release|launch|demo|end of the (?:day|week))|we (?:ship|release|publish|launch))|` +
    String.raw`this (?:afternoon|evening|weekend)|in (?:a|an|one|two|three|a few|\d+) (?:hours?|days?|weeks?)|at some point|some ?day|eventually|` +
    String.raw`after the (?:release|launch|merge|deploy|demo))\b`,
  "i",
);
/** "once #41 merges", "when CI is green": an outside event, not her or this turn. */
const EVENT_LATER =
  /\b(?:once|when|after|as soon as)\s+(?!you\b|you're|you are|this\b|that\b|it's done|it is done)[^.?!\n]{0,60}?\b(?:lands?|landed|merges?|is merged|gets merged|merged|is green|goes green|turns green|passes|is approved|gets approved|is reviewed|is out|ships|is published|is live|replies|responds|answers|gets back|comes back|is back|is released|releases|is deployed|deploys)\b/i;
const EXPLICIT_LATER =
  /\b(?:remind me|don't forget|do not forget|remember to|follow up (?:on|with)|check back|circle back|come back to (?:this|it)|revisit (?:this|it)|park (?:this|it)|for later)\b|\b(?:todo|to-do)\s*:/i;

/** "maybe we cut the release tomorrow?": thinking aloud, not asking for it. */
const MUSING = /^(?:\W*)(?:maybe|perhaps|should we|shall we|what if|could we|do we|would it)\b[^?]*\?\s*$/i;

function isLater(sentence: string): boolean {
  return TIME_LATER.test(sentence) || EVENT_LATER.test(sentence) || EXPLICIT_LATER.test(sentence);
}

function isHerLater(sentence: string): boolean {
  return isLater(sentence) && !MUSING.test(sentence);
}

const DROP_ID = /\b(?:drop|dropped|not needed|no longer|cancel(?:led)?|never ?mind|forget)\b/i;
const DONE_ID = /\b(?:done|did it|i did|finished|kept|fulfilled|closed|sent|posted|merged|fixed|rotated|works)\b/i;

export function detectPrompt(raw: string): PromptDetection {
  const p = classifyUserText(normalize(raw));
  const own = p.origin === "user" ? ownText(p.spans) : "";
  const out: PromptDetection = { own, later: [], drop: false, doneIds: [], dropIds: [] };
  if (!own) return out;

  for (const s of sentences(own)) {
    for (const m of s.matchAll(PROMISE_ID)) {
      if (DROP_ID.test(s)) out.dropIds.push(m[0]);
      else if (DONE_ID.test(s)) out.doneIds.push(m[0]);
    }
  }
  if (out.doneIds.length + out.dropIds.length > 0 && own.length <= 120) return out;

  if (isDropMessage(own)) {
    out.drop = true;
    if (own.length <= 80) return out;
  }
  if (isShortReply(own)) return out;

  const ss = sentences(own);
  const later = ss.filter(isHerLater);
  out.later = later.map((s) => redactSecrets(clip(s)));
  if (later.length < ss.length) out.ask = redactSecrets(clip(own));
  return out;
}

// ── the agent's final message ────────────────────────────────────────

const FENCE = /^[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n[ \t]*\1[ \t]*(?=\n|$)|(?![\s\S]))/gm;
const QUOTED = /^[ \t]*>.*$/gm;

const FUTURE = String.raw`(?:I'll|I will|I'm going to|I am going to|we'll|we will|I can then)`;
const ACTION = String.raw`(?:do|fix|finish|write|build|add|update|run|rerun|re-run|push|merge|send|report|check|look into|draft|prepare|set up|turn|make|publish|schedule|clean|move|ship|open|file|post|comment|reply|respond|ask|ping|tell|share|rebase|deploy|release|tag|wire|port|test|review|retry|rotate|migrate|remove|delete|rename|refactor|document|record|note|follow up|get back|come back|let you know|start|continue|pick up|close|resolve|investigate|dig into|monitor|watch|bump|upgrade|install|configure|try|submit|raise|flag|email|message|forward|split|extract|convert|backfill|rewrite|benchmark|measure|verify|confirm)`;
const COMMITMENT = new RegExp(String.raw`\b${FUTURE}\s+(?:\w+\s+){0,3}?${ACTION}\b`, "i");
const NEXT_STEP = /^\*{0,2}next (?:step|up)\*{0,2}\s*[:\-–—]\s*(.+)$/i;
const OFFER_WORDS =
  /\b(?:if you(?:'d)? (?:like|want|prefer|wish)|happy to|I can also|I could also|let me know if|want me to|shall I|should I|would you like)\b/i;
/** A question that asks for the go-ahead on the plan before it. */
const GO_AHEAD =
  /\b(?:shall I|should I|ok(?:ay)? to|go ahead|proceed|sound (?:good|ok|okay|right)|does (?:that|this) (?:sound|work|look)|want me to (?:go ahead|proceed|start|do (?:it|that|this)))\b[^?]*\?\s*$/i;
/** It waits on her doing something first: "once you've looked", "tell me when ... and I'll", "say go and I'll". */
const WAITS_ON_HER = new RegExp(
  [
    String.raw`\b(?:once|when|after|if|as soon as|until)\s+you(?:'ve|'re|'d| have| are)?\b`,
    String.raw`\byour (?:ok|go|go-ahead|review|approval|call|answer|click|choice|pick)\b`,
    String.raw`^(?:\W*)(?:tell|send|give|show|point|let|run|say|click|tick|set|open|paste|share|reply|pick|choose|approve|confirm|sign|create|install|turn|make|put|type|enter|restart|log|grant|add|drop|move)\b[^.]*?(?:\band|\bthen|,)\s+(?:then\s+)?(?:I'll|I will)\b`,
    String.raw`^(?:if|when|once|after)\b[^,.]*,\s*(?:\w+\s+){0,6}?and (?:I'll|I will)\b`,
    String.raw`^(?:\W*)if (?:that|this|it|the plan) (?:sounds|looks|works|is)\b`,
  ].join("|"),
  "i",
);
const ADDRESSES_HER = /\b(?:you|your)\b/i;

/** "..., which I will not do", "I won't deploy until ...": a refusal, not a promise. */
const REFUSED = /\b(?:won't|will not|would not|wouldn't|not going to|(?:I'll|I will) never)\b/i;
/** Quoted words and table rows are not the agent speaking. */
const QUOTES = /"[^"\n]{1,200}"|“[^”\n]{1,200}”/g;
const TABLE_ROW = /^\s*\|.*\|\s*$/gm;
/** "The page says I'll run ...": someone else's words about the agent. */
const REPORTED = /\b(?:says|said|asks|asked|tells|told|wants|wanted|suggests|suggested)\b(?:\s+\w+){0,3}?\s+(?:that\s+)?(?:I|we)(?:'ll| will)\b/i;
/** A report that starts with what was done: "Wired the button ...", "Moved the code ...". */
const PAST_START = /^(?:I\s+)?[A-Z][a-z]{2,}ed\b/;
const MAX_DONE_TEXTS = 5;
const HEDGED = /\b(?:could|might|may|maybe|perhaps|possibly)\b/i;
/** "at 06:30", "at about 9.30": a time of its own. */
const AT_TIME = /\bat (?:about |around )?\d{1,2}[:.]\d{2}\b/i;

function promiseOf(sentence: string): AgentPromise | null {
  if (sentence.endsWith("?") || OFFER_WORDS.test(sentence)) return null;
  if (REFUSED.test(sentence) || REPORTED.test(sentence)) return null;
  // "This could become a separate ticket later": a maybe, unless it says I'll.
  if (HEDGED.test(sentence) && !COMMITMENT.test(sentence)) return null;
  // Waiting on her first, it is an offer; the agent can record it with --waits-on me.
  if (WAITS_ON_HER.test(sentence)) return null;
  const next = sentence.match(NEXT_STEP);
  let isPromiseSentence = false;
  if (next) {
    const rest = next[1];
    isPromiseSentence = COMMITMENT.test(rest) || !ADDRESSES_HER.test(rest);
  }
  // "I'll ping Sam once CI passes" is owed to Sam: it lasts, it is not a report back to her.
  const reportBack = isPromise(sentence) && !isThirdPartyPromise(sentence);
  if (!isPromiseSentence) isPromiseSentence = reportBack || COMMITMENT.test(sentence) || isThirdPartyPromise(sentence);
  if (!isPromiseSentence) return null;
  const p: AgentPromise = { text: redactSecrets(clip(sentence)), refs: extractRefs(sentence) };
  if (reportBack) p.reportBack = true;
  else if (isLater(sentence) || AT_TIME.test(sentence) || isThirdPartyPromise(sentence) || p.refs.length > 0) p.lasting = true;
  return p;
}

export function detectTurnEnd(raw: string): TurnEndDetection {
  const text = normalize(raw ?? "");
  const body = text.replace(FENCE, "\n").replace(QUOTED, "").replace(TABLE_ROW, "");
  const out: TurnEndDetection = { promises: [], doneIds: [], doneRefs: [], doneTexts: [], question: isOffer(body) };
  if (!body.trim()) return out;

  const paragraphs = body.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  const last = paragraphs.length - 1;
  paragraphs.forEach((para, i) => {
    const ss = sentences(para);
    // "Here is the plan: I'll ... Shall I go ahead?" waits on her yes; it is not a promise yet.
    const askedGoAhead = i === last && ss.length > 0 && GO_AHEAD.test(ss[ss.length - 1]);
    for (const s of ss) {
      if (!askedGoAhead) {
        const p = promiseOf(s.replace(QUOTES, '""'));
        if (p) out.promises.push(p);
      }
      if (NOT_YET.test(s) || isPromise(s) || s.endsWith("?")) continue;
      const ids = [...s.matchAll(PROMISE_ID)].map((m) => m[0]);
      if (ids.length > 0 && DONE_ID.test(s)) out.doneIds.push(...ids);
      if (DONE.test(s)) out.doneRefs.push(...extractRefs(s).filter((r) => !/^p-[0-9a-f]{8}$/.test(r)));
      if ((DONE.test(s) || PAST_START.test(s)) && !NEXT_STEP.test(s) && out.doneTexts.length < MAX_DONE_TEXTS) out.doneTexts.push(redactSecrets(clip(s, 200)));
    }
  });
  out.doneIds = [...new Set(out.doneIds)];
  out.doneRefs = [...new Set(out.doneRefs)];
  return out;
}
