/**
 * Claude Code transcripts: ~/.claude/projects/<slug>/<session>.jsonl, with
 * subagents in <session>/subagents/agent-<id>.jsonl (plus .meta.json), or at
 * the project top level for the older layout. Records follow the envelope
 * format Claude Code writes, including the markers that tell a typed prompt
 * from injected text: origin.kind, promptSource, isMeta, isCompactSummary,
 * isSidechain and toolUseResult.
 */

import { join } from "node:path";
import type { Scenario, SyntheticSession, ToolCall, Turn } from "./model.js";
import { absPath, approxTokens, detHex, detUuid, jsonl, lastActivity, plusMs, writeText } from "./util.js";

const VERSION = "2.1.0";
const MODEL = "claude-synthetic-eval";

export function claudeSlug(project: string): string {
  return project.replace(/[\\/: ]/g, "-");
}

export function claudeToolUseId(session: SyntheticSession, turnIndex: number): string {
  return `toolu_${detHex(session.id, "tool", turnIndex).slice(0, 24)}`;
}

function toolUse(project: string, call: ToolCall): { name: string; input: Record<string, unknown> } {
  switch (call.tool) {
    case "bash":
      return { name: "Bash", input: { command: call.command, description: `Run ${call.command.split(" ")[0]}` } };
    case "edit":
      return {
        name: "Edit",
        input: {
          file_path: absPath(project, call.file),
          old_string: call.old,
          new_string: call.new,
          replace_all: false,
        },
      };
    case "write":
      return { name: "Write", input: { file_path: absPath(project, call.file), content: call.content } };
    case "read":
      return { name: "Read", input: { file_path: absPath(project, call.file) } };
    case "webfetch":
      return { name: "WebFetch", input: { url: call.url, prompt: call.prompt } };
    case "subagent":
      return {
        name: "Agent",
        input: { description: call.description, prompt: call.brief, subagent_type: "general-purpose" },
      };
  }
}

function toolResultText(project: string, call: ToolCall, output: string): string {
  if (output !== "ok") return output;
  if (call.tool === "edit") return `The file ${absPath(project, call.file)} has been updated successfully.`;
  if (call.tool === "write") return `File created successfully at: ${absPath(project, call.file)}`;
  return output;
}

interface BuildOptions {
  project: string;
  sessionId: string;
  sidechain: boolean;
  agentId?: string;
}

/** Build the JSONL records for one session (also used for Entire's full.jsonl). */
export function claudeRecords(s: SyntheticSession, opts: BuildOptions): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  let parentUuid: string | null = null;
  let n = 0;
  const base = () => ({
    parentUuid,
    isSidechain: opts.sidechain,
    userType: "external",
    cwd: opts.project,
    sessionId: opts.sessionId,
    version: VERSION,
    gitBranch: "main",
    ...(opts.agentId ? { agentId: opts.agentId } : {}),
  });
  const push = (rec: Record<string, unknown>) => {
    const uuid = detUuid(s.id, "line", n++);
    out.push({ ...base(), ...rec, uuid });
    parentUuid = uuid;
  };
  const nextKind = (i: number): Turn["kind"] | undefined => {
    for (let j = i + 1; j < s.turns.length; j++) {
      if (s.turns[j].kind !== "noise") return s.turns[j].kind;
    }
    return undefined;
  };

  s.turns.forEach((turn, i) => {
    switch (turn.kind) {
      case "user":
        push({
          type: "user",
          message: { role: "user", content: turn.text },
          timestamp: turn.at,
          ...(opts.sidechain ? {} : { origin: { kind: "human" }, promptSource: "typed", turnOrigin: "human" }),
        });
        break;
      case "assistant": {
        const final = nextKind(i) !== "tool";
        push({
          type: "assistant",
          message: {
            model: MODEL,
            id: `msg_${detHex(s.id, "msg", i).slice(0, 24)}`,
            type: "message",
            role: "assistant",
            content: [{ type: "text", text: turn.text }],
            stop_reason: final ? "end_turn" : null,
            stop_sequence: null,
            usage: {
              input_tokens: 6,
              cache_creation_input_tokens: 180,
              cache_read_input_tokens: 9000 + i * 150,
              output_tokens: approxTokens(turn.text),
            },
          },
          requestId: `req_${detHex(s.id, "req", i).slice(0, 24)}`,
          timestamp: turn.at,
        });
        break;
      }
      case "tool": {
        const id = claudeToolUseId(s, i);
        const { name, input } = toolUse(opts.project, turn.call);
        push({
          type: "assistant",
          message: {
            model: MODEL,
            id: `msg_${detHex(s.id, "msg", i).slice(0, 24)}`,
            type: "message",
            role: "assistant",
            content: [{ type: "tool_use", id, name, input }],
            stop_reason: "tool_use",
            stop_sequence: null,
            usage: {
              input_tokens: 6,
              cache_creation_input_tokens: 120,
              cache_read_input_tokens: 9000 + i * 150,
              output_tokens: 60,
            },
          },
          requestId: `req_${detHex(s.id, "req", i).slice(0, 24)}`,
          timestamp: turn.at,
        });
        const text = toolResultText(opts.project, turn.call, turn.output);
        const content = turn.call.tool === "subagent" ? [{ type: "text", text }] : text;
        push({
          type: "user",
          message: {
            role: "user",
            content: [{ tool_use_id: id, type: "tool_result", content, ...(turn.isError ? { is_error: true } : {}) }],
          },
          toolUseResult:
            turn.call.tool === "bash"
              ? {
                  stdout: turn.isError ? "" : text,
                  stderr: turn.isError ? text : "",
                  interrupted: false,
                  isImage: false,
                }
              : { type: "text", content: text },
          sourceToolAssistantUUID: parentUuid,
          timestamp: plusMs(turn.at, 1500),
        });
        break;
      }
      case "noise":
        switch (turn.noise) {
          case "system_reminder":
          case "injected_context":
            push({
              type: "user",
              message: { role: "user", content: [{ type: "text", text: turn.text }] },
              isMeta: true,
              timestamp: turn.at,
            });
            break;
          case "task_notification":
            push({
              type: "user",
              message: { role: "user", content: turn.text },
              timestamp: turn.at,
              origin: { kind: "task-notification" },
              promptSource: "system",
              turnOrigin: "task_notification",
            });
            break;
          case "compaction_summary":
            push({
              type: "system",
              subtype: "compact_boundary",
              content: "Conversation compacted",
              isMeta: false,
              level: "info",
              compactMetadata: { trigger: "auto", preTokens: 151000 },
              timestamp: turn.at,
            });
            push({
              type: "user",
              message: { role: "user", content: turn.text },
              isVisibleInTranscriptOnly: true,
              isCompactSummary: true,
              timestamp: plusMs(turn.at, 200),
            });
            break;
          case "interrupt":
            push({
              type: "user",
              message: { role: "user", content: [{ type: "text", text: turn.text }] },
              timestamp: turn.at,
            });
            break;
          case "subagent_brief":
            push({ type: "user", message: { role: "user", content: turn.text }, timestamp: turn.at });
            break;
          default:
            push({ type: "user", message: { role: "user", content: turn.text }, timestamp: turn.at });
        }
        break;
    }
  });
  return out;
}

/** Write one Claude Code session (main or subagent) under `home`. */
export function writeClaudeSession(home: string, scenario: Scenario, s: SyntheticSession): string[] {
  const projectDir = join(home, ".claude", "projects", claudeSlug(scenario.project));
  const mtime = lastActivity(s);

  if (s.kind === "main") {
    const path = join(projectDir, `${s.id}.jsonl`);
    writeText(path, jsonl(claudeRecords(s, { project: scenario.project, sessionId: s.id, sidechain: false })), mtime);
    return [path];
  }

  const parent = scenario.sessions.find((p) => p.id === s.parentId);
  if (!parent) throw new Error(`subagent ${s.key} has no parent`);
  const agentId = s.id.replace(/^agent-/, "");
  const records = claudeRecords(s, { project: scenario.project, sessionId: parent.id, sidechain: true, agentId });

  if (s.legacyLayout) {
    const path = join(projectDir, `${s.id}.jsonl`);
    writeText(path, jsonl(records), mtime);
    return [path];
  }

  const brief = s.turns.find((t) => t.kind === "noise" && t.noise === "subagent_brief");
  const callIndex = parent.turns.findIndex(
    (t) =>
      t.kind === "tool" && t.call.tool === "subagent" && brief && t.call.brief === (brief as { text: string }).text,
  );
  const call = parent.turns[callIndex];
  const path = join(projectDir, parent.id, "subagents", `${s.id}.jsonl`);
  writeText(path, jsonl(records), mtime);
  const meta = {
    agentType: "general-purpose",
    description: call && call.kind === "tool" && call.call.tool === "subagent" ? call.call.description : undefined,
    toolUseId: callIndex >= 0 ? claudeToolUseId(parent, callIndex) : undefined,
    finished: true,
  };
  const metaPath = path.replace(/\.jsonl$/, ".meta.json");
  writeText(metaPath, JSON.stringify(meta, null, 2) + "\n", mtime);
  return [path, metaPath];
}
