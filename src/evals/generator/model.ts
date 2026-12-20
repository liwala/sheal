/**
 * Agent-neutral shape of a synthetic session. Writers turn it into each
 * agent's on-disk format (Claude Code JSONL, Codex rollouts, Gemini CLI
 * JSONL, Antigravity transcripts, Entire checkpoints, Amp file changes).
 */

import type { EvalAgent, NoiseKind } from "../types.js";

export type ToolCall =
  | { tool: "bash"; command: string }
  | { tool: "edit"; file: string; old: string; new: string }
  | { tool: "write"; file: string; content: string }
  | { tool: "read"; file: string }
  | { tool: "webfetch"; url: string; prompt: string }
  | { tool: "subagent"; description: string; brief: string };

export type Turn =
  | { kind: "user"; at: string; text: string }
  | { kind: "assistant"; at: string; text: string }
  | { kind: "tool"; at: string; call: ToolCall; output: string; isError?: boolean }
  | { kind: "noise"; at: string; noise: NoiseKind; text: string };

export interface AmpChange {
  file: string;
  isNewFile: boolean;
  reverted: boolean;
  at: string;
  diff: string;
}

export interface SyntheticSession {
  /** Scenario-internal name (C1, X2, ...), never written to disk */
  key: string;
  agent: EvalAgent;
  /** The id sheal uses to load it (session id, checkpoint id, thread id) */
  id: string;
  startedAt: string;
  turns: Turn[];
  kind: "main" | "subagent";
  /** For subagent transcripts: the parent session id */
  parentId?: string;
  /** Claude only: write the subagent transcript at the project top level (older Claude Code layout) */
  legacyLayout?: boolean;
  /** Entire only: the agent session id stored inside the checkpoint */
  innerSessionId?: string;
  /** Amp only: file changes (Amp keeps no conversation) */
  ampChanges?: AmpChange[];
}

export interface Scenario {
  project: string;
  projectName: string;
  now: string;
  sessions: SyntheticSession[];
}
