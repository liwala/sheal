/**
 * Codex rollouts: ~/.codex/sessions/YYYY/MM/DD/rollout-<time>-<id>.jsonl with
 * session_meta, turn_context, response_item (messages, exec_command calls,
 * apply_patch custom tool calls) and event_msg records. Injected AGENTS.md
 * and <environment_context> arrive as user input_text, as in real rollouts.
 */

import { join } from "node:path";
import type { Scenario, SyntheticSession } from "./model.js";
import { absPath, detHex, jsonl, lastActivity, patchLines, plusMs, writeText } from "./util.js";

export function writeCodexSession(home: string, scenario: Scenario, s: SyntheticSession): string[] {
  const start = s.startedAt;
  const [date] = start.split("T");
  const [y, m, d] = date.split("-");
  const stamp = start.slice(0, 19).replace(/:/g, "-");
  const path = join(home, ".codex", "sessions", y, m, d, `rollout-${stamp}-${s.id}.jsonl`);
  const project = scenario.project;

  const out: Record<string, unknown>[] = [
    {
      timestamp: start,
      type: "session_meta",
      payload: {
        id: s.id,
        timestamp: start,
        cwd: project,
        originator: "codex_cli_rs",
        cli_version: "0.50.0",
        instructions: null,
        source: "cli",
        model_provider: "openai",
        git: {
          commit_hash: detHex(s.id, "git").slice(0, 40),
          branch: "main",
          repository_url: "https://example.test/synthetic/repo.git",
        },
      },
    },
    {
      timestamp: start,
      type: "response_item",
      payload: {
        type: "message",
        role: "developer",
        content: [
          {
            type: "input_text",
            text: "<permissions instructions>\nFilesystem sandboxing: workspace-write.\n</permissions instructions>",
          },
        ],
      },
    },
  ];

  s.turns.forEach((turn, i) => {
    const callId = `call_${detHex(s.id, "call", i).slice(0, 24)}`;
    switch (turn.kind) {
      case "noise":
        out.push({
          timestamp: turn.at,
          type: "response_item",
          payload: { type: "message", role: "user", content: [{ type: "input_text", text: turn.text }] },
        });
        break;
      case "user":
        out.push({
          timestamp: turn.at,
          type: "turn_context",
          payload: {
            cwd: project,
            approval_policy: "on-request",
            sandbox_policy: { type: "workspace-write" },
            model: "gpt-synthetic-codex",
            effort: "medium",
            summary: "auto",
          },
        });
        out.push({
          timestamp: turn.at,
          type: "response_item",
          payload: { type: "message", role: "user", content: [{ type: "input_text", text: turn.text }] },
        });
        out.push({
          timestamp: turn.at,
          type: "event_msg",
          payload: { type: "user_message", message: turn.text, images: [] },
        });
        break;
      case "assistant":
        out.push({
          timestamp: turn.at,
          type: "response_item",
          payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: turn.text }] },
        });
        out.push({ timestamp: turn.at, type: "event_msg", payload: { type: "agent_message", message: turn.text } });
        break;
      case "tool": {
        const call = turn.call;
        if (call.tool === "edit" || call.tool === "write") {
          const file = absPath(project, call.file);
          const body =
            call.tool === "edit"
              ? `*** Update File: ${file}\n@@\n${patchLines(call.old, call.new)}`
              : `*** Add File: ${file}\n${patchLines("", call.content.replace(/\n$/, ""))}`;
          out.push({
            timestamp: turn.at,
            type: "response_item",
            payload: {
              type: "custom_tool_call",
              status: "completed",
              call_id: callId,
              name: "apply_patch",
              input: `*** Begin Patch\n${body}\n*** End Patch\n`,
            },
          });
          out.push({
            timestamp: plusMs(turn.at, 900),
            type: "response_item",
            payload: {
              type: "custom_tool_call_output",
              call_id: callId,
              output: JSON.stringify({
                output: turn.output,
                metadata: { exit_code: turn.isError ? 1 : 0, duration_seconds: 0.1 },
              }),
            },
          });
        } else {
          const cmd =
            call.tool === "bash" ? call.command : call.tool === "read" ? `cat ${call.file}` : `echo ${call.tool}`;
          out.push({
            timestamp: turn.at,
            type: "response_item",
            payload: {
              type: "function_call",
              name: "exec_command",
              arguments: JSON.stringify({ cmd, workdir: project }),
              call_id: callId,
            },
          });
          out.push({
            timestamp: plusMs(turn.at, 900),
            type: "response_item",
            payload: {
              type: "function_call_output",
              call_id: callId,
              output: `Chunk ID: ${detHex(s.id, "chunk", i).slice(0, 6)}\nWall time: 0.4 seconds\nProcess exited with code ${turn.isError ? 1 : 0}\nOutput:\n${turn.output}`,
            },
          });
        }
        break;
      }
    }
  });

  writeText(path, jsonl(out), lastActivity(s));
  return [path];
}
