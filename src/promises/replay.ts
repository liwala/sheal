/**
 * Replay a Claude Code transcript through the promise hooks, as if they had
 * been installed when it was written: a prompt hook for each prompt the
 * person submitted (with the `source` Claude Code would have given), a stop
 * hook at each end of a turn (the last assistant message, and the turn so
 * far for the gate). For evals and for checking the recorder on old logs.
 *
 * With `agentCommands`, the `sheal promise` commands the agent ran through
 * Bash are applied too, as they would have been for real.
 */

import { createReadStream } from "node:fs";
import { basename } from "node:path";
import { createInterface } from "node:readline";
import { claudeRecordText, classifyClaudeUserRecord, toolInputText, toolResultProvenance, type TextSpan } from "@liwala/agent-sessions";
import { recordPrompt, recordStop, promiseId } from "./recorder.js";
import { clip } from "./detect.js";
import type { AddEvent, PromiseEvent } from "./types.js";

export interface ReplayOptions {
  /** Apply `sheal promise add|done|drop|supersede` commands the agent ran. */
  agentCommands?: boolean;
}

export interface ReplayResult {
  sessionId: string;
  events: PromiseEvent[];
  /** Her prompts that the hook recorded something for, and the ids it made. */
  prompts: Array<{ uuid: string; at: string; ids: string[] }>;
  /** Ends of turns, with the promises each made. */
  stops: Array<{ uuid: string; at: string; ids: string[] }>;
}

type Rec = Record<string, unknown>;

interface FinalMessage {
  id: string;
  texts: string[];
  at: string;
  uuid: string;
  ended: boolean;
}

function blocks(rec: Rec): Rec[] {
  const c = (rec.message as Rec | undefined)?.content;
  return Array.isArray(c) ? (c as Rec[]) : [];
}

/** The `source` Claude Code puts on UserPromptSubmit for this record, or null when no hook fires for it. */
export function promptSource(rec: Rec): string | null | undefined {
  if (rec.type !== "user" || rec.isMeta || rec.isCompactSummary || "toolUseResult" in rec) return null;
  if (blocks(rec).some((b) => b.type === "tool_result")) return null;
  const ps = rec.promptSource;
  const origin = (rec.origin as Rec | undefined)?.kind;
  if (ps === "sdk" || rec.entrypoint === "sdk-cli") return "sdk";
  if (ps === "system" || origin === "task-notification" || origin === "auto-continuation") return "system";
  if (ps === "typed" || ps === "queued" || ps === "suggestion_accepted" || origin === "human") return "user";
  return undefined;
}

function shellWords(cmd: string): string[] {
  const out: string[] = [];
  for (const m of cmd.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g)) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

/** `sheal promise ...` run by the agent, as the events the CLI would have appended. */
function agentCommand(command: string, at: string, cwd: string | undefined): PromiseEvent[] {
  const out: PromiseEvent[] = [];
  for (const part of command.split(/&&|;|\n/)) {
    const w = shellWords(part.trim());
    const i = w.findIndex((x, j) => x === "sheal" && w[j + 1] === "promise");
    if (i < 0) continue;
    const [op, ...rest] = w.slice(i + 2);
    const flag = (name: string) => {
      const k = rest.indexOf(name);
      return k >= 0 ? rest[k + 1] : undefined;
    };
    if (op === "done" || op === "drop") {
      out.push({ v: 1, op, id: rest[0], at, by: "agent", evidence: flag("--evidence"), note: flag("--note") });
    } else if (op === "supersede" && flag("--by")) {
      out.push({ v: 1, op, id: rest[0], at, by: "agent", supersededBy: flag("--by") });
    } else if (op === "add") {
      const text = clip(rest.filter((x, k) => !x.startsWith("--") && !(k > 0 && rest[k - 1].startsWith("--"))).join(" "));
      if (!text) continue;
      const by = flag("--by") === "agent" ? "agent" : "me";
      const e: AddEvent = { v: 1, op: "add", id: promiseId("cli", cwd ?? "", at, text), at, kind: by === "agent" ? "promise" : "later", by, text, agent: "cli", via: "cli" };
      if (cwd) e.cwd = cwd;
      if (flag("--waits-on") === "me") e.waitsOn = "me";
      out.push(e);
    }
  }
  return out;
}

export async function replayClaudeTranscript(path: string, opts: ReplayOptions = {}): Promise<ReplayResult> {
  const result: ReplayResult = { sessionId: basename(path, ".jsonl"), events: [], prompts: [], stops: [] };
  let spans: TextSpan[] = [];
  const calls = new Map<string, { name?: string; input?: unknown }>();
  let cwd: string | undefined;
  // The final message so far: Claude Code writes each block as its own record, sharing the message id.
  let final = null as FinalMessage | null;

  // The Stop hook fires once, when the turn really ends: at the next turn-starting record, or at the end of the file.
  const stop = () => {
    if (!final?.ended) return;
    const text = final.texts.join("\n");
    const where = { agent: "claude-code", session: result.sessionId, cwd, at: final.at };
    const ev = recordStop({ ...where, lastMessage: text, turnSpans: spans });
    result.events.push(...ev);
    result.stops.push({ uuid: final.uuid, at: final.at, ids: ev.filter((e): e is AddEvent => e.op === "add").map((e) => e.id) });
    final = null;
  };

  const rl = createInterface({ input: createReadStream(path, { encoding: "utf-8" }), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.includes('"type":"user"') && !line.includes('"type":"assistant"')) continue;
    let rec: Rec;
    try {
      rec = JSON.parse(line) as Rec;
    } catch {
      continue;
    }
    const at = typeof rec.timestamp === "string" ? rec.timestamp : "";
    if (!at || rec.isSidechain === true) continue;
    if (typeof rec.sessionId === "string") result.sessionId = rec.sessionId;
    if (typeof rec.cwd === "string") cwd = rec.cwd;

    if (rec.type === "user") {
      const source = promptSource(rec);
      const results = blocks(rec).filter((b) => b.type === "tool_result");
      if (results.length) {
        for (const b of results) {
          const call = calls.get(String(b.tool_use_id ?? ""));
          const content = b.content;
          const text = typeof content === "string" ? content : Array.isArray(content) ? (content as Rec[]).map((x) => (typeof x.text === "string" ? x.text : "")).join("\n") : "";
          if (text) spans.push({ ...toolResultProvenance(call?.name, call?.input), text });
        }
        continue;
      }
      if (source === null) {
        spans.push(...classifyClaudeUserRecord(rec).spans);
        continue;
      }
      const { text } = claudeRecordText(rec);
      const p = classifyClaudeUserRecord(rec);
      if (!p.spans.some((x) => x.text.trim())) continue;
      // A new prompt (hers, a wake-up, a notification) starts a new turn.
      stop();
      spans = [...p.spans];
      const ev = recordPrompt({ agent: "claude-code", session: result.sessionId, cwd, at, prompt: text, source });
      result.events.push(...ev);
      const ids = ev.filter((e): e is AddEvent => e.op === "add").map((e) => e.id);
      if (ids.length) result.prompts.push({ uuid: String(rec.uuid ?? at), at, ids });
      continue;
    }

    const message = rec.message as Rec | undefined;
    if (rec.isApiErrorMessage === true || message?.model === "<synthetic>") continue;
    const id = typeof message?.id === "string" ? message.id : String(rec.uuid ?? at);
    if (final?.id !== id) final = { id, texts: [], at, uuid: String(rec.uuid ?? at), ended: false };
    final.at = at;
    final.uuid = String(rec.uuid ?? at);
    for (const b of blocks(rec)) {
      if (b.type === "text" && typeof b.text === "string") {
        final.texts.push(b.text);
        spans.push({ origin: "agent", kind: "reply", text: b.text });
      }
      if (b.type === "tool_use") {
        if (typeof b.id === "string") calls.set(b.id, { name: String(b.name ?? ""), input: b.input });
        const input = toolInputText(b.input);
        if (input) spans.push({ origin: "agent", kind: "tool-call", text: input });
        const command = (b.input as Rec | undefined)?.command;
        if (opts.agentCommands && b.name === "Bash" && typeof command === "string") result.events.push(...agentCommand(command, at, cwd));
      }
    }
    const reason = message?.stop_reason;
    final.ended = reason === "end_turn" || reason === "stop_sequence";
    if (blocks(rec).some((b) => b.type === "tool_use")) final = { ...final, texts: [], ended: false };
  }
  stop();
  return result;
}
