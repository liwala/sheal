/**
 * Gemini CLI and Antigravity CLI sessions.
 *
 * Gemini CLI (current recorder): ~/.gemini/tmp/<project>/chats/session-<time>-<id8>.jsonl.
 * The first line is session metadata; each message line is followed by a
 * {$set: {lastUpdated}} record, and a message re-appended with the same id
 * replaces the earlier copy. Subagents go to chats/<parentSessionId>/<id>.jsonl
 * with kind "subagent". Older Gemini CLI versions wrote one .json file per
 * session instead; sheal's reader still only looks for those.
 *
 * Antigravity CLI: ~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/transcript.jsonl,
 * one step per line (USER_INPUT, PLANNER_RESPONSE, GENERIC).
 */

import { createHash } from "node:crypto";
import { join } from "node:path";
import type { Scenario, SyntheticSession, ToolCall } from "./model.js";
import { absPath, approxTokens, detHex, detUuid, jsonl, lastActivity, plusMs, writeText } from "./util.js";

function geminiTool(
  project: string,
  call: ToolCall,
): { name: string; displayName: string; args: Record<string, unknown> } {
  switch (call.tool) {
    case "bash":
      return {
        name: "run_shell_command",
        displayName: "Shell",
        args: { command: call.command, description: `Run ${call.command.split(" ")[0]}` },
      };
    case "edit":
      return {
        name: "replace",
        displayName: "Edit",
        args: { file_path: absPath(project, call.file), old_string: call.old, new_string: call.new },
      };
    case "write":
      return {
        name: "write_file",
        displayName: "WriteFile",
        args: { file_path: absPath(project, call.file), content: call.content },
      };
    case "read":
      return { name: "read_file", displayName: "ReadFile", args: { absolute_path: absPath(project, call.file) } };
    case "webfetch":
      return { name: "web_fetch", displayName: "WebFetch", args: { prompt: `${call.prompt} ${call.url}` } };
    case "subagent":
      return {
        name: "delegate_to_agent",
        displayName: "Delegate",
        args: { agent_name: "generalist", prompt: call.brief },
      };
  }
}

export function geminiProjectDir(home: string, scenario: Scenario): string {
  return join(home, ".gemini", "tmp", scenario.projectName);
}

export function writeGeminiSession(home: string, scenario: Scenario, s: SyntheticSession): string[] {
  const project = scenario.project;
  const dir = geminiProjectDir(home, scenario);
  const written: string[] = [];

  const rootFile = join(dir, ".project_root");
  writeText(rootFile, `${project}\n`);
  const projectsFile = join(home, ".gemini", "projects.json");
  writeText(projectsFile, JSON.stringify({ projects: { [project]: scenario.projectName } }, null, 2) + "\n");
  written.push(rootFile, projectsFile);

  const stamp = s.startedAt.slice(0, 16).replace(/:/g, "-");
  const path =
    s.kind === "subagent"
      ? join(dir, "chats", s.parentId!, `${s.id}.jsonl`)
      : join(dir, "chats", `session-${stamp}-${s.id.slice(0, 8)}.jsonl`);

  const out: Record<string, unknown>[] = [
    {
      sessionId: s.id,
      projectHash: createHash("sha256").update(project).digest("hex"),
      startTime: s.startedAt,
      lastUpdated: lastActivity(s),
      kind: s.kind,
    },
  ];
  const set = (at: string) => out.push({ $set: { lastUpdated: at } });
  const tokens = (text: string) => {
    const output = approxTokens(text);
    return { input: 1400, output, cached: 0, thoughts: 0, tool: 0, total: 1400 + output };
  };
  let streamedOnce = false;

  s.turns.forEach((turn, i) => {
    const id = detUuid(s.id, "msg", i);
    switch (turn.kind) {
      case "user":
      case "noise":
        out.push({ id, timestamp: turn.at, type: "user", content: [{ text: turn.text }] });
        set(turn.at);
        break;
      case "assistant": {
        const msg = {
          id,
          timestamp: turn.at,
          type: "gemini",
          thoughts: [],
          tokens: tokens(turn.text),
          model: "gemini-synthetic",
        };
        if (!streamedOnce) {
          // The recorder appends a partial message while streaming, then the
          // full one with the same id, which replaces it.
          streamedOnce = true;
          out.push({ ...msg, content: [{ text: turn.text.slice(0, Math.ceil(turn.text.length / 2)) }] });
          set(turn.at);
        }
        out.push({ ...msg, content: [{ text: turn.text }] });
        set(turn.at);
        break;
      }
      case "tool": {
        const { name, displayName, args } = geminiTool(project, turn.call);
        const callId = `${name}-${detHex(s.id, "call", i).slice(0, 12)}`;
        out.push({
          id,
          timestamp: turn.at,
          type: "gemini",
          content: [],
          toolCalls: [
            {
              id: callId,
              name,
              args,
              result: [{ functionResponse: { id: callId, name, response: { output: turn.output } } }],
              status: turn.isError ? "error" : "success",
              timestamp: plusMs(turn.at, 800),
              displayName,
              description: "",
            },
          ],
          thoughts: [],
          tokens: tokens(JSON.stringify(args)),
          model: "gemini-synthetic",
        });
        set(plusMs(turn.at, 800));
        break;
      }
    }
  });

  writeText(path, jsonl(out), lastActivity(s));
  written.push(path);
  return written;
}

function antigravityTool(project: string, call: ToolCall): { name: string; args: Record<string, unknown> } {
  switch (call.tool) {
    case "bash":
      return {
        name: "run_command",
        args: { CommandLine: call.command, WaitMsBeforeAsync: 0, toolSummary: `Run ${call.command.split(" ")[0]}` },
      };
    case "edit":
      return {
        name: "edit_file",
        args: {
          TargetFile: absPath(project, call.file),
          TargetContent: call.old,
          ReplacementContent: call.new,
          toolSummary: "Edit file",
        },
      };
    case "write":
      return {
        name: "write_file",
        args: { Path: absPath(project, call.file), Content: call.content, Overwrite: false },
      };
    case "read":
      return { name: "read_file", args: { Path: absPath(project, call.file) } };
    case "webfetch":
      return { name: "read_url_content", args: { Url: call.url } };
    case "subagent":
      return { name: "browser_subagent", args: { Task: call.brief } };
  }
}

export function writeAntigravitySession(home: string, scenario: Scenario, s: SyntheticSession): string[] {
  const path = join(home, ".gemini", "antigravity-cli", "brain", s.id, ".system_generated", "logs", "transcript.jsonl");
  const out: Record<string, unknown>[] = [];
  let step = 0;
  const push = (rec: Record<string, unknown>) =>
    out.push({ step_index: step++, status: "DONE", ...rec, truncated_fields: [] });

  for (const turn of s.turns) {
    switch (turn.kind) {
      case "user":
      case "noise":
        push({
          type: "USER_INPUT",
          source: "USER_EXPLICIT",
          created_at: turn.at,
          content: `<USER_REQUEST>\n${turn.text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: ${turn.at}.\nThe user's OS version is linux.\n</ADDITIONAL_METADATA>`,
        });
        break;
      case "assistant":
        push({
          type: "PLANNER_RESPONSE",
          source: "MODEL",
          created_at: turn.at,
          content: turn.text,
          tool_calls: [],
          model: "antigravity-synthetic",
          input_tokens: 2100,
          output_tokens: approxTokens(turn.text),
          cache_read_tokens: 1800,
          thinking: "",
        });
        break;
      case "tool": {
        const { name, args } = antigravityTool(scenario.project, turn.call);
        push({
          type: "PLANNER_RESPONSE",
          source: "MODEL",
          created_at: turn.at,
          content: "",
          tool_calls: [{ name, args }],
          model: "antigravity-synthetic",
          input_tokens: 2100,
          output_tokens: 40,
          cache_read_tokens: 1800,
          thinking: "",
        });
        push({
          type: "GENERIC",
          source: "MODEL",
          created_at: plusMs(turn.at, 700),
          content: turn.output,
          ...(name === "run_command" ? { exit_code: turn.isError ? 1 : 0 } : {}),
        });
        break;
      }
    }
  }

  writeText(path, jsonl(out), lastActivity(s));
  return [path];
}
