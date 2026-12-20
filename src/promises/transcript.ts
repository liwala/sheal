/**
 * The current turn of a Claude Code transcript, read from the end of the
 * file: who wrote each span (for the output gate) and the final message.
 * Bounded: a hook reads at most the last `maxBytes`, never the whole log.
 */

import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import {
  classifyClaudeUserRecord,
  toolInputText,
  toolResultProvenance,
  type TextSpan,
} from "@liwala/agent-sessions";

export const TURN_TAIL_BYTES = 512 * 1024;

export interface ClaudeTurn {
  spans: TextSpan[];
  /** The text of the last assistant message. */
  lastText?: string;
}

type Rec = Record<string, unknown>;

function tail(path: string, bytes: number): string {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - bytes);
    const buf = Buffer.alloc(size - start);
    readSync(fd, buf, 0, buf.length, start);
    const text = buf.toString("utf-8");
    return start === 0 ? text : text.slice(text.indexOf("\n") + 1);
  } finally {
    closeSync(fd);
  }
}

function blocks(rec: Rec): Array<Rec> {
  const content = (rec.message as Rec | undefined)?.content;
  return Array.isArray(content) ? (content as Rec[]) : [];
}

function blockText(b: Rec): string {
  const c = b.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return (c as Rec[]).filter((x) => typeof x?.text === "string").map((x) => x.text as string).join("\n");
  return "";
}

/** A user record that starts a turn: a prompt (typed or injected), not a tool result or meta text. */
function startsTurn(rec: Rec): boolean {
  if (rec.type !== "user" || rec.isMeta || "toolUseResult" in rec) return false;
  if (blocks(rec).some((b) => b.type === "tool_result")) return false;
  const p = classifyClaudeUserRecord(rec);
  return p.origin !== "tool" && p.spans.some((s) => s.text.trim());
}

/** The turn in progress, or undefined when its start is not in the last `maxBytes` (then the gate cannot vouch for it). */
export function readClaudeTurn(path: string, maxBytes = TURN_TAIL_BYTES): ClaudeTurn | undefined {
  let text: string;
  try {
    text = tail(path, maxBytes);
  } catch {
    return undefined;
  }
  const recs: Rec[] = [];
  for (const line of text.split("\n")) {
    if (!line.includes('"type":"user"') && !line.includes('"type":"assistant"')) continue;
    try {
      const r = JSON.parse(line) as Rec;
      if (r.type === "user" || r.type === "assistant") recs.push(r);
    } catch {
      // torn line
    }
  }
  let start = -1;
  for (let i = recs.length - 1; i >= 0; i--) {
    if (startsTurn(recs[i])) {
      start = i;
      break;
    }
  }
  if (start < 0) return undefined;

  const spans: TextSpan[] = [];
  const calls = new Map<string, { name?: string; input?: unknown }>();
  let lastText: string | undefined;
  let lastId: unknown;
  for (const rec of recs.slice(start)) {
    if (rec.type === "assistant") {
      const texts: string[] = [];
      // Claude Code writes each block of a message as its own record; the final message is all of them.
      const id = (rec.message as Record<string, unknown> | undefined)?.id;
      if (id === undefined || id !== lastId) lastText = undefined;
      lastId = id;
      for (const b of blocks(rec)) {
        if (b.type === "text" && typeof b.text === "string") texts.push(b.text);
        if (b.type === "tool_use") {
          if (typeof b.id === "string") calls.set(b.id, { name: String(b.name ?? ""), input: b.input });
          const input = toolInputText(b.input);
          if (input) spans.push({ origin: "agent", kind: "tool-call", text: input });
        }
      }
      if (texts.length) {
        const t = texts.join("\n");
        spans.push({ origin: "agent", kind: "reply", text: t });
        lastText = lastText ? `${lastText}\n${t}` : t;
      }
      if (blocks(rec).some((b) => b.type === "tool_use")) lastText = undefined;
      continue;
    }
    const results = blocks(rec).filter((b) => b.type === "tool_result");
    if (results.length || "toolUseResult" in rec) {
      for (const b of results) {
        const call = calls.get(String(b.tool_use_id ?? ""));
        const p = toolResultProvenance(call?.name, call?.input);
        const t = blockText(b);
        if (t) spans.push({ ...p, text: t });
      }
      continue;
    }
    spans.push(...classifyClaudeUserRecord(rec).spans);
  }
  return { spans, lastText };
}
