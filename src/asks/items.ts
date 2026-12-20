/**
 * What kind of loose end an ask left behind. Promises count; offers do not.
 *
 * - third-party-promise: the agent (or she) promised something to someone else:
 *   "I'll ask on #12", "follow-up PR". Ranked highest: someone outside is waiting.
 * - commitment: "I'll do X", "still running, I'll report back".
 * - blocking-decision: a question that the work waits on.
 * - offer: "want me to…?", or the agent's own wording suggestion. Never a loose end.
 * - none: a completion report, or nothing left to do.
 */

import { isOffer, isPromise } from "./status.js";
import type { Ask } from "./loader.js";

export type ItemClass = "third-party-promise" | "commitment" | "blocking-decision" | "offer" | "none";

/** Lower ranks first in the loose-end list. */
export const CLASS_RANK: Record<ItemClass, number> = {
  "third-party-promise": 0,
  commitment: 1,
  "blocking-decision": 2,
  offer: 3,
  none: 4,
};

export const LOOSE_END_CLASSES: ItemClass[] = ["third-party-promise", "commitment", "blocking-decision"];

const FUTURE = String.raw`(?:I'll|I will|I'm going to|I am going to|we'll|we will|I can then|next,? I)`;
const REACH = String.raw`(?:ask|reply|respond|answer|comment|post|write back|email|message|ping|send|follow up|get back|open|file|submit|raise|flag|tell|update|share|forward)`;
const PLACE = String.raw`(?:on|to|in|with|for|under)\s+(?:the\s+)?(?:#\d+|[\w.-]+\/[\w.-]+#\d+|PR\b|pull request|issue|upstream|maintainers?|reviewers?|thread|channel|mailing list|forum)`;
const THIRD_PARTY = new RegExp(
  String.raw`\b${FUTURE}\s+(?:\w+\s+){0,4}?${REACH}\b[^.?!\n]{0,80}?\b${PLACE}` +
    String.raw`|\bfollow-?up (?:PR|pull request|issue|patch)\b`,
  "i",
);
/** "I'll ask Sam", "we'll send it to Ana": a named person. Case matters here, so no "i" flag. */
const TO_NAMED = new RegExp(
  String.raw`\b(?:I'll|I will|I'm going to|[Ww]e'll|[Ww]e will)\s+(?:\w+\s+){0,3}?${REACH}\b(?:[^.?!\n]{0,60}?\b(?:to|with|for)\s+|\s+)([A-Z][a-z]{2,})\b` +
    String.raw`|\b(?:I|[Ww]e) (?:promised|told) ([A-Z][a-z]{2,}) (?:I|we)'?d\b`,
);
const NOT_A_PERSON = new Set(
  "You Your The This That These Those It Its Monday Tuesday Wednesday Thursday Friday Saturday Sunday Today Tomorrow Substack Medium LinkedIn GitHub Buffer Claude Codex Slack Discord Mastodon Bluesky Google Gmail".split(" "),
);

/** A promise to someone outside the conversation. */
export function isThirdPartyPromise(text: string): boolean {
  const tail = text.trim().slice(-700);
  const m = tail.match(THIRD_PARTY);
  // "I'll send it to you" is a promise to her, not to a third party.
  if (m && !/\b(to|for|with) you\b/i.test(m[0])) return true;
  for (const n of tail.matchAll(new RegExp(TO_NAMED, "g"))) {
    const name = n[1] ?? n[2];
    if (name && !NOT_A_PERSON.has(name)) return true;
  }
  return false;
}

const COMMIT = new RegExp(
  String.raw`\b${FUTURE}\s+(?:\w+\s+){0,3}?(?:do|fix|finish|write|build|add|update|run|push|merge|send|report|check|look into|draft|prepare|set up|turn|make|publish|schedule|clean up|move|ship)\b`,
  "i",
);

/** The agent said it will do something, in the last lines of its reply. */
export function isCommitment(text: string): boolean {
  if (isPromise(text)) return true;
  const lines = text.trim().split(/\n+/).slice(-3).join("\n").slice(-400);
  return COMMIT.test(lines) && !/\b(if you|once you|when you|want me|shall i|should i)\b/i.test(lines);
}

const PURE_OFFER =
  /\b(want me to|do you want me to|would you like me to|shall i|should i|shall we|should we|happy to|i can also|i could also|if you('d)? (like|want)|say (the word|["'“]?(go|yes|ok)\b)|let me know if you('d)? (like|want)|ready when you are)\b/i;
/** The question names alternatives, or asks her for something only she knows. */
const CHOICE =
  /\b(or (stop|keep|wait|skip|leave|both|neither|not|should|do|go|use|change)\b|which|what|where|whether|how (do|should|would) you|tell me (what|which|its|the|whether|how)|confirm\b|one-word answer)/i;
/** The agent's own wording suggestion: a quoted phrase and "keep it, or change?". */
const WORDING =
  /["“][^"”]{3,}["”][^?]{0,160}\b(use it|use them|keep it|keep yours|cut it|change it|reword|plainer|clearer|which (one|version|do you pick)|your call on each|(a\)|\(a\)) or)\b|\b(use it|use them|keep it|keep yours|cut it),? or (reword|change|keep|cut)\b|\bwhat'?s your call on each\b|\bwhich (do you pick|one) for each\b/i;

function lastQuestion(text: string): string {
  const tail = text.trim().slice(-500);
  const parts = tail.split(/(?<=[.!?])\s+|\n+/).filter((p) => p.trim());
  const q = [...parts].reverse().find((p) => p.includes("?"));
  return q ?? parts.slice(-2).join(" ");
}

/** An offer the agent made, as opposed to a question the work waits on. */
export function isPureOffer(text: string): boolean {
  const tail = text.trim().slice(-500);
  if (WORDING.test(tail)) return true;
  const q = lastQuestion(text);
  return PURE_OFFER.test(q) && !CHOICE.test(q.replace(PURE_OFFER, ""));
}

export function classifyItem(ask: Pick<Ask, "text" | "evidence" | "status" | "reason">): ItemClass {
  const reply = ask.evidence ?? "";
  if (isThirdPartyPromise(reply) || isThirdPartyPromise(ask.text.slice(0, 600))) return "third-party-promise";
  if (ask.status === "done" || ask.status === "dropped") return "none";
  if (isCommitment(reply)) return "commitment";
  if (ask.status === "open") return "commitment";
  if (isOffer(reply)) return isPureOffer(reply) ? "offer" : "blocking-decision";
  return "none";
}
