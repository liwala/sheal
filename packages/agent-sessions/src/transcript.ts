/**
 * Parses JSONL transcripts from different agents into normalized SessionEntry format.
 *
 * Each agent stores transcripts in its own format:
 * - Claude Code: JSONL with envelope wrapper { type, message: { role, content }, uuid, timestamp }
 * - Cursor: SQLite-derived entries
 * - Gemini CLI: JSONL with Gemini API format
 * - OpenCode: JSONL with OpenAI-compatible format
 *
 * This module normalizes all formats into a common SessionEntry structure.
 */

import type { AgentType, SessionEntry, EntryType } from "./types.js";
import {
  classifyClaudeUserRecord,
  classifyUserText,
  toolInputText,
  toolResultProvenance,
  type MessageProvenance,
  type TextSpan,
} from "./provenance.js";

/** Tool calls seen so far, by id, so each result can be traced to the tool that produced it. */
interface ParseContext {
  tools: Map<string, { name: string; input: unknown }>;
}

/**
 * Parse a JSONL transcript into normalized session entries.
 *
 * Every entry carries its provenance (origin and spans): what the person
 * typed, what the agent wrote, and what came from tools, web pages, pasted
 * text or the agent tool itself. User-role messages that were injected
 * (system reminders, task notifications, compaction summaries, interrupts)
 * come back as type "system".
 */
export function parseTranscript(
  content: string,
  agent?: AgentType,
): SessionEntry[] {
  const lines = content.trim().split("\n").filter(Boolean);
  const entries: SessionEntry[] = [];
  const ctx: ParseContext = { tools: new Map() };

  for (const line of lines) {
    try {
      const raw = JSON.parse(line);
      const result = normalizeEntry(raw, ctx, agent);
      if (result) {
        if (Array.isArray(result)) {
          entries.push(...result);
        } else {
          entries.push(result);
        }
      }
    } catch {
      // Skip malformed lines
    }
  }

  return entries;
}

/**
 * Normalize a raw transcript entry based on agent type.
 */
function normalizeEntry(
  raw: Record<string, unknown>,
  ctx: ParseContext,
  agent?: AgentType,
): SessionEntry | SessionEntry[] | null {
  // Claude Code envelope format (real transcripts): { type, message, uuid, timestamp }
  if (detectClaudeEnvelopeFormat(raw)) {
    return normalizeClaudeEnvelopeEntry(raw, ctx);
  }

  // Raw Anthropic API format (test fixtures, older transcripts): { role, content }
  if (agent === "Claude Code" || detectClaudeRawFormat(raw)) {
    return normalizeClaudeRawEntry(raw, ctx);
  }

  // Gemini CLI format
  if (agent === "Gemini CLI" || detectGeminiFormat(raw)) {
    return normalizeGeminiEntry(raw);
  }

  // Generic / OpenAI-compatible format (OpenCode, Copilot CLI)
  return normalizeGenericEntry(raw);
}

/** A user-role message, typed "system" when the agent tool injected it. */
function userEntry(base: { uuid: string; timestamp?: string; content: string }, p: MessageProvenance): SessionEntry {
  return { ...base, type: p.origin === "system" ? "system" : "user", origin: p.origin, spans: p.spans };
}

function agentText(base: { uuid: string; timestamp?: string; content: string }, type: EntryType): SessionEntry {
  return { ...base, type, origin: "agent", spans: base.content ? [{ origin: "agent", kind: "reply", text: base.content }] : [] };
}

function toolCallEntry(
  ctx: ParseContext,
  block: Record<string, unknown>,
  fallbackUuid: string,
  timestamp?: string,
): SessionEntry {
  const name = block.name as string;
  const input = block.input;
  if (typeof block.id === "string") ctx.tools.set(block.id, { name, input });
  const text = toolInputText(input);
  return {
    uuid: (block.id as string) ?? fallbackUuid,
    type: "tool",
    timestamp,
    content: `Tool: ${name}`,
    toolName: name,
    toolInput: input,
    filesAffected: extractFilesFromToolInput(name, input as Record<string, unknown>),
    origin: "agent",
    spans: text ? [{ origin: "agent", kind: "tool-call", text }] : [],
  };
}

function toolResultEntry(
  ctx: ParseContext,
  block: Record<string, unknown>,
  fallbackUuid: string,
  timestamp?: string,
): SessionEntry {
  const content = typeof block.content === "string" ? block.content : JSON.stringify(block.content);
  const call = typeof block.tool_use_id === "string" ? ctx.tools.get(block.tool_use_id) : undefined;
  const p = toolResultProvenance(call?.name, call?.input);
  const spans: TextSpan[] = content ? [{ ...p, text: content }] : [];
  return {
    uuid: (block.tool_use_id as string) ?? fallbackUuid,
    type: "tool",
    timestamp,
    content,
    toolOutput: block.content,
    origin: p.origin,
    spans,
  };
}

/**
 * Detect Claude Code envelope format (real transcripts from Claude Code sessions).
 * These have a top-level "type" field like "user", "assistant", "system", "progress"
 * and a nested "message" object with { role, content }.
 */
function detectClaudeEnvelopeFormat(raw: Record<string, unknown>): boolean {
  const type = raw.type as string;
  return (
    (type === "user" || type === "assistant" || type === "system" || type === "progress") &&
    "uuid" in raw
  );
}

/**
 * Detect raw Anthropic API message format (used in test fixtures).
 */
function detectClaudeRawFormat(raw: Record<string, unknown>): boolean {
  return (
    typeof raw.role === "string" &&
    (raw.role === "user" || raw.role === "assistant") &&
    (Array.isArray(raw.content) || typeof raw.content === "string") &&
    !("message" in raw)
  );
}

/**
 * Detect Gemini CLI format.
 */
function detectGeminiFormat(raw: Record<string, unknown>): boolean {
  return "parts" in raw || raw.role === "model";
}

/**
 * Normalize a Claude Code envelope entry.
 *
 * Real Claude Code transcripts use an envelope format:
 * {
 *   type: "user" | "assistant" | "system" | "progress",
 *   message: { role: "user"|"assistant", content: string | ContentBlock[] },
 *   uuid: "...",
 *   timestamp: "...",
 *   sessionId: "...",
 *   parentUuid: "...",
 * }
 *
 * Types we care about:
 * - "user": user messages (message.content is the prompt text)
 * - "assistant": assistant responses (message.content is ContentBlock[])
 * - "system": system messages
 * - "progress": hook events, tool progress — skip these
 * - "file-history-snapshot": file snapshots — skip these
 * - "queue-operation": queue ops — skip these
 * - "last-prompt": session end marker — skip
 */
function normalizeClaudeEnvelopeEntry(raw: Record<string, unknown>, ctx: ParseContext): SessionEntry | SessionEntry[] | null {
  const type = raw.type as string;
  const uuid = (raw.uuid as string) ?? "";
  const timestamp = raw.timestamp as string | undefined;

  // Skip non-message types
  if (type === "progress" || type === "file-history-snapshot" || type === "queue-operation" || type === "last-prompt") {
    return null;
  }

  const message = raw.message as Record<string, unknown> | undefined;
  if (!message) return null;

  const role = message.role as string;
  const content = message.content;

  // Simple text content (common for user messages)
  if (typeof content === "string") {
    const base = { uuid, timestamp, content };
    if (mapRole(type) === "user") return userEntry(base, classifyClaudeUserRecord(raw));
    return agentText(base, mapRole(type));
  }

  // Content block array (common for assistant messages)
  if (Array.isArray(content)) {
    const blocks = content as Array<Record<string, unknown>>;

    // Collect all entries from this message
    // A single assistant message can contain text + multiple tool_use blocks
    const toolBlocks = blocks.filter((b) => b.type === "tool_use");
    const resultBlocks = blocks.filter((b) => b.type === "tool_result");
    const textBlocks = blocks.filter((b) => b.type === "text" && b.text);

    // Return all tool_use blocks as separate entries
    if (toolBlocks.length > 0) {
      const toolEntries: SessionEntry[] = toolBlocks.map((tb) => toolCallEntry(ctx, tb, uuid, timestamp));
      // Also include any text blocks (assistant reasoning before tool calls)
      if (textBlocks.length > 0) {
        toolEntries.unshift(
          agentText({ uuid, timestamp, content: textBlocks.map((b) => b.text).join("\n") }, mapRole(role || type)),
        );
      }
      return toolEntries.length === 1 ? toolEntries[0] : toolEntries;
    }

    // Tool results
    if (resultBlocks.length > 0) {
      return toolResultEntry(ctx, resultBlocks[0], uuid, timestamp);
    }

    // Text blocks
    if (textBlocks.length > 0) {
      const base = { uuid, timestamp, content: textBlocks.map((b) => b.text).join("\n") };
      if (mapRole(role || type) === "user") return userEntry(base, classifyClaudeUserRecord(raw));
      return agentText(base, mapRole(role || type));
    }

    // Thinking blocks only — skip (contains signature data, not useful)
    const hasOnlyThinking = blocks.every((b) => b.type === "thinking" || b.type === "redacted_thinking");
    if (hasOnlyThinking) return null;
  }

  return null;
}

/**
 * Normalize a raw Anthropic API message (legacy/test format).
 */
function normalizeClaudeRawEntry(raw: Record<string, unknown>, ctx: ParseContext): SessionEntry | null {
  const role = raw.role as string;
  const uuid = (raw.id as string) ?? (raw.uuid as string) ?? "";
  const textEntry = (content: string): SessionEntry =>
    mapRole(role) === "user" ? userEntry({ uuid, content }, classifyUserText(content)) : agentText({ uuid, content }, mapRole(role));

  // Simple text content
  if (typeof raw.content === "string") {
    return textEntry(raw.content);
  }

  // Content block array
  if (Array.isArray(raw.content)) {
    const blocks = raw.content as Array<Record<string, unknown>>;

    const toolBlock = blocks.find((b) => b.type === "tool_use");
    if (toolBlock) {
      const { timestamp: _t, ...entry } = toolCallEntry(ctx, toolBlock, uuid);
      return entry;
    }

    const resultBlock = blocks.find((b) => b.type === "tool_result");
    if (resultBlock) {
      const { timestamp: _t, ...entry } = toolResultEntry(ctx, resultBlock, uuid);
      return entry;
    }

    const textBlocks = blocks.filter((b) => b.type === "text");
    if (textBlocks.length > 0) {
      return textEntry(textBlocks.map((b) => b.text).join("\n"));
    }
  }

  return null;
}

/**
 * Normalize a Gemini CLI transcript entry.
 */
function normalizeGeminiEntry(raw: Record<string, unknown>): SessionEntry | null {
  const role = raw.role as string;
  const parts = raw.parts as Array<Record<string, unknown>> | undefined;

  if (!parts || parts.length === 0) return null;

  const textParts = parts.filter((p) => typeof p.text === "string");
  if (textParts.length > 0) {
    const base = { uuid: (raw.id as string) ?? "", content: textParts.map((p) => p.text).join("\n") };
    const type = role === "model" ? "assistant" : mapRole(role);
    return type === "user" ? userEntry(base, classifyUserText(base.content)) : agentText(base, type);
  }

  const fnCall = parts.find((p) => p.functionCall != null);
  if (fnCall) {
    const fc = fnCall.functionCall as Record<string, unknown>;
    const text = toolInputText(fc.args);
    return {
      uuid: (raw.id as string) ?? "",
      type: "tool",
      content: `Tool: ${fc.name}`,
      toolName: fc.name as string,
      toolInput: fc.args,
      origin: "agent",
      spans: text ? [{ origin: "agent", kind: "tool-call", text }] : [],
    };
  }

  return null;
}

/**
 * Normalize a generic/OpenAI-compatible entry.
 */
function normalizeGenericEntry(raw: Record<string, unknown>): SessionEntry | null {
  const role = raw.role as string | undefined;
  const content = raw.content as string | undefined;

  if (!role || content === undefined) return null;

  const base = { uuid: (raw.id as string) ?? "", content: typeof content === "string" ? content : JSON.stringify(content) };
  const type = mapRole(role);
  if (type === "user") return userEntry(base, classifyUserText(base.content));
  if (type === "tool") {
    const p = toolResultProvenance(undefined, undefined);
    return { ...base, type, origin: p.origin, spans: base.content ? [{ ...p, text: base.content }] : [] };
  }
  if (type === "system") {
    return { ...base, type, origin: "system", spans: base.content ? [{ origin: "system", kind: "injected-context", text: base.content }] : [] };
  }
  return agentText(base, type);
}

/**
 * Map agent-specific roles to our normalized EntryType.
 */
function mapRole(role: string): EntryType {
  switch (role) {
    case "user":
      return "user";
    case "assistant":
    case "model":
      return "assistant";
    case "tool":
    case "function":
      return "tool";
    case "system":
      return "system";
    default:
      return "assistant";
  }
}

/**
 * Extract file paths from tool input for file-modifying tools.
 */
function extractFilesFromToolInput(
  toolName: string,
  input: Record<string, unknown>,
): string[] {
  if (!input) return [];

  const fileTools = ["Write", "Edit", "NotebookEdit", "mcp__acp__Write", "mcp__acp__Edit"];

  if (fileTools.includes(toolName)) {
    const filePath = input.file_path ?? input.filePath ?? input.path;
    if (typeof filePath === "string") return [filePath];
  }

  return [];
}
