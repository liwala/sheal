/**
 * Decide who wrote a user-role message in an agent transcript, for asks.
 *
 * The decision itself lives in the shared session parser
 * (@liwala/agent-sessions, provenance.ts), so asks, digest, retro and ask
 * read the same origins. This module maps those origins onto who asked:
 * the person, an agent, automation, an interrupt, or nobody (skip).
 */

import {
  classifyClaudeUserRecord,
  classifyCodexUserText as codexProvenance,
  ownText,
  untrustedText,
  type MessageProvenance,
} from "@liwala/agent-sessions";

export type UserEntryKind =
  /** The person typed it (or ran a slash command). */
  | "me"
  /** Text the person pasted or relayed from someone else, with no words of their own. Never an ask. */
  | "forwarded"
  /** An agent asking another agent (subagent brief or coordinator message). */
  | "agent"
  /** Task notifications, background events, auto-continuation. */
  | "automation"
  /** "[Request interrupted by user]". */
  | "interrupt"
  /** Tool results, injected skill/system text, compaction summaries, command output. */
  | "skip";

export interface ClassifiedEntry {
  kind: UserEntryKind;
  /** The ask text with injected and forwarded blocks removed (for "forwarded": the forwarded text). */
  text: string;
  /** Forwarded text found inside the message, if any. */
  forwarded?: string;
}

const SKIP: ClassifiedEntry = { kind: "skip", text: "" };

function toAskKind(p: MessageProvenance, raw: string): ClassifiedEntry {
  const forwarded = untrustedText(p.spans.filter((s) => s.origin !== "system"));
  switch (p.origin) {
    case "user": {
      const own = ownText(p.spans);
      return forwarded ? { kind: "me", text: own, forwarded } : { kind: "me", text: own };
    }
    case "agent": {
      const own = p.spans
        .filter((s) => s.origin === "agent")
        .map((s) => s.text)
        .join("")
        .trim();
      return own || forwarded ? { kind: "agent", text: own || forwarded } : SKIP;
    }
    case "system":
      if (p.kind === "task-notification" || p.kind === "auto-continuation") return { kind: "automation", text: raw.trim() };
      if (p.kind === "interrupt") return { kind: "interrupt", text: "" };
      return SKIP;
    case "tool":
      return SKIP;
    default:
      return forwarded ? { kind: "forwarded", text: forwarded, forwarded } : SKIP;
  }
}

export function classifyClaudeUserEntry(entry: Record<string, unknown>): ClassifiedEntry {
  const p = classifyClaudeUserRecord(entry);
  const raw = p.spans.map((s) => s.text).join("\n");
  return toAskKind(p, raw);
}

/** Codex injects repository instructions and environment context as user messages. */
export function classifyCodexUserText(text: string): ClassifiedEntry {
  return toAskKind(codexProvenance(text), text);
}
