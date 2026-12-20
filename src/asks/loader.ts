/**
 * Collect asks from agent session logs, filtered by each message's own time.
 *
 * Claude Code: ~/.claude/projects/<slug>/<session>.jsonl, plus subagent
 * transcripts in <session>/subagents/agent-*.jsonl (asks from agent to agent).
 * Codex: ~/.codex/sessions/**\/rollout-*.jsonl via @liwala/agent-sessions.
 *
 * Files are streamed line by line: long-running sessions can be hundreds of MB.
 */

import { createReadStream, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { homedir } from "node:os";
import { createInterface } from "node:readline";
import {
  listAllNativeProjects,
  listCodexProjects,
  listCodexSessionsForProject,
  loadCodexSession,
} from "@liwala/agent-sessions";
import { classifyClaudeUserEntry, classifyCodexUserText } from "./classify.js";
import { buildAsks } from "./status.js";
import type { Asker, AskStatus, BuiltAsk, ConversationEvent } from "./status.js";
import type { ItemClass } from "./items.js";
import type { Closure, TimelineEntry } from "./closure.js";
import type { WorldCheck } from "./world.js";
import { JUDGE_PROMPT_HEAD } from "./judge.js";

export interface Ask {
  id: string;
  timestamp: string;
  /** Agent tool that ran the session: claude-code, codex. */
  agent: string;
  project: string;
  cwd: string;
  sessionId: string;
  /** For agent asks: the session that spawned the subagent. */
  parentSessionId?: string;
  subagent?: { id: string; description?: string; type?: string };
  asker: Asker;
  text: string;
  /** Text forwarded inside the message (pasted content, other people's comments). */
  forwarded?: string;
  followUps: string[];
  status: AskStatus;
  reason: string;
  evidence: string;
  judgedBy: "heuristic" | "haiku";
  /** What the same asker said next in the session. Used for judging; not printed. */
  next?: string;
  /** When the last reply (the evidence) was written. */
  evidenceAt?: string;
  /** The status from this session's window alone, before reading to the end. */
  windowStatus?: AskStatus;
  /** What kind of loose end it left: a promise, a commitment, a blocking decision, an offer, or none. */
  class?: ItemClass;
  /** What closed it later: a message, a report, or a check of the world. */
  closure?: Closure;
  /** World checks that ran, with what each one saw. */
  checks?: WorldCheck[];
  /** She dismissed it with `sheal asks dismiss`. */
  dismissed?: { at: string; label?: string; note?: string };
  /** Open on both signals: the rules, and no closure found. */
  looseEnd?: boolean;
  /** Place in the loose-end list, when it made the list. */
  rank?: number;
  /** The promise hooks saw this ask's session (ADR 0007): the record, not the rules, says if it is open. */
  recorded?: boolean;
  /** Promises recorded from this ask: hers, and the agent's at the end of its turn. */
  promises?: PromiseRef[];
}

/** A recorded promise, as `sheal asks` shows it. */
export interface PromiseRef {
  id: string;
  kind: "ask" | "later" | "promise";
  by: "me" | "agent";
  status: "open" | "done" | "dropped" | "superseded";
  text: string;
  at: string;
  evidence?: string;
}

export interface AgentScan {
  agent: string;
  available: boolean;
  sessions: number;
  error?: string;
}

export interface CollectOptions {
  since: Date;
  until: Date;
  project?: string;
  includeAutomation?: boolean;
  now?: Date;
  /** A session written to within this window is treated as still running. */
  activeWithinMs?: number;
}

export interface CollectResult {
  asks: Ask[];
  scans: AgentScan[];
  /** Her messages and agent replies since the window opened, in every project, for reading to the end. */
  timeline: TimelineEntry[];
}

const DEFAULT_ACTIVE_WITHIN_MS = 10 * 60_000;
/** Keep enough text for evidence and judging; the formatter trims for display. */
const MAX_TEXT = 4000;

export async function collectAsks(opts: CollectOptions): Promise<CollectResult> {
  const asks: Ask[] = [];
  const scans: AgentScan[] = [];
  const timeline: TimelineEntry[] = [];

  try {
    const claude = await collectClaude(opts, timeline);
    asks.push(...claude.asks);
    scans.push({ agent: "claude-code", available: true, sessions: claude.sessions });
  } catch (e) {
    scans.push({ agent: "claude-code", available: false, sessions: 0, error: errorMessage(e) });
  }

  try {
    const codex = collectCodex(opts, timeline);
    asks.push(...codex.asks);
    scans.push({ agent: "codex", available: true, sessions: codex.sessions });
  } catch (e) {
    scans.push({ agent: "codex", available: false, sessions: 0, error: errorMessage(e) });
  }

  asks.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  return { asks, scans, timeline };
}

/** Keep what can close an ask later: her messages and agent replies since the window opened. */
function addToTimeline(
  timeline: TimelineEntry[],
  events: ConversationEvent[],
  since: Date,
  where: { sessionId: string; agent: string; subagent: boolean; project: string },
): void {
  const from = since.toISOString();
  for (const e of events) {
    if (e.ts < from) continue;
    // Only her own words can settle a loose end; forwarded text never speaks for her.
    if (e.type === "ask" && e.asker === "me") {
      timeline.push({ ts: e.ts, role: "her", text: e.text, ...where });
    } else if (e.type === "assistant-text" && e.text.trim()) {
      timeline.push({ ts: e.ts, role: "assistant", text: e.text, ...where });
    }
  }
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Compare without case or punctuation: Claude Code slugs turn "_" and "." into "-". */
function normalize(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function matchesProject(filter: string | undefined, ...candidates: string[]): boolean {
  if (!filter) return true;
  const f = normalize(filter);
  return candidates.some((c) => normalize(c).includes(f));
}

function inWindow(ts: string, since: Date, until: Date): boolean {
  const t = Date.parse(ts);
  return !isNaN(t) && t >= since.getTime() && t <= until.getTime();
}

function clip(text: string): string {
  return text.length > MAX_TEXT ? text.slice(0, MAX_TEXT) : text;
}

// ── Claude Code ──────────────────────────────────────────────────────

interface ClaudeTranscript {
  events: ConversationEvent[];
  cwd?: string;
  firstTimestamp?: string;
  /** Agent tool_use id → the prompt it was given (to recover fork briefs). */
  agentPrompts: Map<string, string>;
}

const AGENT_TOOLS = new Set(["Agent", "Task"]);

async function readClaudeTranscript(path: string, mode: "main" | "subagent"): Promise<ClaudeTranscript> {
  const events: ConversationEvent[] = [];
  const agentPrompts = new Map<string, string>();
  let cwd: string | undefined;
  let firstTimestamp: string | undefined;

  const rl = createInterface({ input: createReadStream(path, { encoding: "utf-8" }), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line) continue;
    // Fast path: most lines are bookkeeping records that start with their type.
    if (line.startsWith('{"type":"') && !line.startsWith('{"type":"user"') && !line.startsWith('{"type":"assistant"')) {
      continue;
    }
    if (!line.includes('"type":"user"') && !line.includes('"type":"assistant"')) continue;

    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    const ts = typeof obj.timestamp === "string" ? obj.timestamp : "";
    if (!ts) continue;

    if (obj.type === "user") {
      if (!firstTimestamp) firstTimestamp = ts;
      if (!cwd && typeof obj.cwd === "string") cwd = obj.cwd;
      const c = classifyClaudeUserEntry(obj);
      if (c.kind === "skip") continue;
      if (c.kind === "interrupt") {
        events.push({ type: "interrupt", ts });
        continue;
      }
      // sheal's own judge runs are not asks of hers.
      if (c.text.startsWith(JUDGE_PROMPT_HEAD)) continue;
      let asker: Asker = c.kind;
      if (mode === "subagent" && (c.kind === "me" || c.kind === "forwarded")) asker = "agent";
      events.push({
        type: "ask",
        asker,
        text: clip(c.text),
        ts,
        id: typeof obj.uuid === "string" ? obj.uuid : ts,
        forwarded: c.forwarded && c.kind !== "forwarded" ? clip(c.forwarded) : undefined,
      });
      continue;
    }

    if (obj.type === "assistant") {
      if (!firstTimestamp) firstTimestamp = ts;
      const message = obj.message as Record<string, unknown> | undefined;
      const content = Array.isArray(message?.content) ? (message!.content as Array<Record<string, unknown>>) : [];
      const stop = message?.stop_reason;
      const final = stop === "end_turn" || stop === "stop_sequence";
      const isError = obj.isApiErrorMessage === true || message?.model === "<synthetic>";

      for (const block of content) {
        if (block?.type === "tool_use") {
          events.push({ type: "activity", ts });
          const input = block.input as Record<string, unknown> | undefined;
          if (AGENT_TOOLS.has(String(block.name)) && typeof block.id === "string" && typeof input?.prompt === "string") {
            agentPrompts.set(block.id, input.prompt);
          }
        }
      }
      const text = content
        .filter((b) => b?.type === "text" && typeof b.text === "string")
        .map((b) => b.text as string)
        .join("\n")
        .trim();
      if (isError) {
        events.push({ type: "activity", ts });
      } else if (text) {
        events.push({ type: "assistant-text", text: clip(text), ts, final });
      } else if (final) {
        events.push({ type: "assistant-text", text: "", ts, final: true });
      }
    }
  }
  return { events, cwd, firstTimestamp, agentPrompts };
}

interface SubagentMeta {
  agentType?: string;
  description?: string;
  toolUseId?: string;
  isFork?: boolean;
  finished?: boolean;
}

function readSubagentMeta(jsonlPath: string): SubagentMeta {
  const metaPath = jsonlPath.replace(/\.jsonl$/, ".meta.json");
  if (!existsSync(metaPath)) return {};
  try {
    return JSON.parse(readFileSync(metaPath, "utf-8")) as SubagentMeta;
  } catch {
    return {};
  }
}

async function collectClaude(opts: CollectOptions, timeline: TimelineEntry[]): Promise<{ asks: Ask[]; sessions: number }> {
  const now = (opts.now ?? new Date()).getTime();
  const activeWithin = opts.activeWithinMs ?? DEFAULT_ACTIVE_WITHIN_MS;
  const sinceMs = opts.since.getTime();
  const root = join(homedir(), ".claude", "projects");
  const asks: Ask[] = [];
  let sessions = 0;

  for (const project of listAllNativeProjects()) {
    if (!matchesProject(opts.project, project.name, project.projectPath, project.slug)) continue;
    const dir = join(root, project.slug);
    let files: string[];
    try {
      files = readdirSync(dir).filter((f) => f.endsWith(".jsonl"));
    } catch {
      continue;
    }

    for (const file of files) {
      const path = join(dir, file);
      let mtime: number;
      try {
        mtime = statSync(path).mtimeMs;
      } catch {
        continue;
      }
      // Nothing in a file can be newer than its last write.
      if (mtime < sinceMs) continue;

      const sessionId = basename(file, ".jsonl");
      const transcript = await readClaudeTranscript(path, "main");
      const cwd = transcript.cwd ?? project.projectPath;
      // The session's own cwd names the project better than a guess from the slug.
      const projectName = transcript.cwd ? basename(transcript.cwd) : project.name;
      addToTimeline(timeline, transcript.events, opts.since, { sessionId, agent: "claude-code", subagent: false, project: projectName });
      const built = buildAsks(transcript.events, {
        sessionActive: now - mtime < activeWithin,
        includeAutomation: opts.includeAutomation,
      });
      const inRange = built.filter((a) => inWindow(a.ts, opts.since, opts.until));
      if (inRange.length > 0) sessions++;
      for (const b of inRange) {
        asks.push(toAsk(b, { agent: "claude-code", project: projectName, cwd, sessionId }));
      }

      const subDir = join(dir, sessionId, "subagents");
      if (!existsSync(subDir)) continue;
      for (const sub of readdirSync(subDir).filter((f) => f.endsWith(".jsonl"))) {
        const subPath = join(subDir, sub);
        let subMtime: number;
        try {
          subMtime = statSync(subPath).mtimeMs;
        } catch {
          continue;
        }
        if (subMtime < sinceMs) continue;

        const meta = readSubagentMeta(subPath);
        const subTranscript = await readClaudeTranscript(subPath, "subagent");
        const events = withBrief(subTranscript, meta, transcript.agentPrompts);
        const subBuilt = buildAsks(events, {
          sessionActive: meta.finished !== true && now - subMtime < activeWithin,
          includeAutomation: opts.includeAutomation,
        });
        const agentId = basename(sub, ".jsonl").replace(/^agent-/, "");
        addToTimeline(timeline, subTranscript.events, opts.since, {
          sessionId: `${sessionId}/${agentId}`,
          agent: "claude-code",
          subagent: true,
          project: projectName,
        });
        for (const b of subBuilt.filter((a) => inWindow(a.ts, opts.since, opts.until))) {
          asks.push(
            toAsk(b, {
              agent: "claude-code",
              project: projectName,
              cwd: subTranscript.cwd ?? cwd,
              sessionId: `${sessionId}/${agentId}`,
              parentSessionId: sessionId,
              subagent: { id: agentId, description: meta.description, type: meta.agentType },
            }),
          );
        }
      }
    }
  }
  return { asks, sessions };
}

/**
 * Forked subagents inherit the parent's context, so their transcript has no
 * brief of its own. Recover it from the parent's Agent tool call.
 */
function withBrief(t: ClaudeTranscript, meta: SubagentMeta, parentPrompts: Map<string, string>): ConversationEvent[] {
  const firstAsk = t.events.findIndex((e) => e.type === "ask" && e.asker === "agent");
  const firstReply = t.events.findIndex((e) => e.type === "assistant-text" || e.type === "activity");
  if (firstAsk >= 0 && (firstReply < 0 || firstAsk < firstReply)) return t.events;

  const prompt = (meta.toolUseId && parentPrompts.get(meta.toolUseId)) || meta.description;
  if (!prompt || !t.firstTimestamp) return t.events;
  const brief: ConversationEvent = {
    type: "ask",
    asker: "agent",
    text: clip(prompt),
    ts: t.firstTimestamp,
    id: meta.toolUseId ?? t.firstTimestamp,
  };
  return [brief, ...t.events];
}

function toAsk(
  b: BuiltAsk,
  where: Pick<Ask, "agent" | "project" | "cwd" | "sessionId" | "parentSessionId" | "subagent">,
): Ask {
  return {
    id: b.id,
    timestamp: b.ts,
    ...where,
    asker: b.asker,
    text: b.text,
    forwarded: b.forwarded,
    followUps: b.followUps,
    status: b.status,
    reason: b.reason,
    evidence: b.evidence,
    judgedBy: "heuristic",
    next: b.next,
    evidenceAt: b.evidenceAt,
  };
}

// ── Codex ────────────────────────────────────────────────────────────

function collectCodex(opts: CollectOptions, timeline: TimelineEntry[]): { asks: Ask[]; sessions: number } {
  const asks: Ask[] = [];
  let sessions = 0;
  const now = (opts.now ?? new Date()).getTime();
  const activeWithin = opts.activeWithinMs ?? DEFAULT_ACTIVE_WITHIN_MS;

  for (const project of listCodexProjects()) {
    if (!matchesProject(opts.project, project.name, project.projectPath)) continue;
    for (const info of listCodexSessionsForProject(project.projectPath)) {
      // A session that started after the window cannot hold asks inside it.
      if (Date.parse(info.createdAt) > opts.until.getTime()) continue;
      const loaded = loadCodexSession(info.sessionId);
      if (!loaded) continue;

      const events: ConversationEvent[] = [];
      let last = 0;
      for (const entry of loaded.entries) {
        const ts = entry.timestamp ?? info.createdAt;
        last = Math.max(last, Date.parse(ts) || 0);
        if (entry.role === "user") {
          const c = classifyCodexUserText(entry.content);
          if (c.kind === "skip") continue;
          events.push({ type: "ask", asker: c.kind as Asker, text: clip(c.text), ts, id: `${info.sessionId}@${ts}` });
        } else if (entry.role === "assistant") {
          if (entry.toolName) events.push({ type: "activity", ts });
          else if (entry.content.trim()) events.push({ type: "assistant-text", text: clip(entry.content.trim()), ts, final: true });
        } else {
          events.push({ type: "activity", ts });
        }
      }
      if (last < opts.since.getTime()) continue;
      addToTimeline(timeline, events, opts.since, { sessionId: info.sessionId, agent: "codex", subagent: false, project: project.name });

      const built = buildAsks(events, { sessionActive: now - last < activeWithin, includeAutomation: opts.includeAutomation });
      const inRange = built.filter((a) => inWindow(a.ts, opts.since, opts.until));
      if (inRange.length > 0) sessions++;
      for (const b of inRange) {
        asks.push(toAsk(b, { agent: "codex", project: project.name, cwd: project.projectPath, sessionId: info.sessionId }));
      }
    }
  }
  return { asks, sessions };
}
