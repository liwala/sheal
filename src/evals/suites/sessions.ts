/**
 * Load a dataset's sessions through sheal's own readers, the way `retro`,
 * `ask` and `browse` see them, with every reader pointed at the dataset home.
 */

import { join } from "node:path";
import {
  listAmpThreadFiles,
  listCheckpoints,
  listCodexSessionsForProject,
  listGeminiSessionsForProject,
  listNativeSessions,
  loadCheckpoint,
  loadCodexSessionCheckpoint,
  loadNativeSession,
} from "@liwala/agent-sessions";
import type { Checkpoint } from "@liwala/agent-sessions";
import type { Dataset } from "../dataset.js";
import type { EvalAgent, SessionLabel } from "../types.js";

export type ReaderState = "loaded" | "not-listed" | "load-failed" | "no-reader";

export interface LoadedSession {
  label: SessionLabel;
  state: ReaderState;
  checkpoint?: Checkpoint;
  /** User-role entries as sheal reads them */
  userEntries: Array<{ text: string; ts?: string }>;
  toolCalls: number;
  files: string[];
  reverted?: number;
}

export interface AgentLoad {
  agent: EvalAgent;
  /** Session ids the reader lists for the project */
  listed: string[];
  sessions: LoadedSession[];
  reader: boolean;
}

function fromCheckpoint(label: SessionLabel, cp: Checkpoint | null): LoadedSession {
  if (!cp || cp.sessions.length === 0) return { label, state: "load-failed", userEntries: [], toolCalls: 0, files: [] };
  const s = cp.sessions[0];
  return {
    label,
    state: "loaded",
    checkpoint: cp,
    userEntries: s.transcript.filter((e) => e.type === "user").map((e) => ({ text: e.content, ts: e.timestamp })),
    toolCalls: s.transcript.filter((e) => e.type === "tool" && e.toolName).length,
    files: s.metadata.filesTouched ?? [],
  };
}

const missing = (label: SessionLabel, state: ReaderState): LoadedSession => ({
  label,
  state,
  userEntries: [],
  toolCalls: 0,
  files: [],
});

export async function loadAgentSessions(ds: Dataset): Promise<AgentLoad[]> {
  const home = ds.home;
  const project = ds.project;
  if (!home || !project) throw new Error("this suite needs a dataset with a home and a project (see EVALS.md)");
  const main = (agent: EvalAgent) => ds.labels.sessions.filter((s) => s.agent === agent && s.kind !== "subagent");
  const out: AgentLoad[] = [];

  {
    const root = join(home, ".claude");
    const listed = listNativeSessions(project, { root }).map((s) => s.sessionId);
    const sessions = main("claude").map((l) =>
      listed.includes(l.id) ? fromCheckpoint(l, loadNativeSession(project, l.id, { root })) : missing(l, "not-listed"),
    );
    out.push({ agent: "claude", listed, sessions, reader: true });
  }
  {
    const root = join(home, ".codex");
    const listed = listCodexSessionsForProject(project, { root }).map((s) => s.sessionId);
    const sessions = main("codex").map((l) =>
      listed.includes(l.id)
        ? fromCheckpoint(l, loadCodexSessionCheckpoint(l.id, project, { root }))
        : missing(l, "not-listed"),
    );
    out.push({ agent: "codex", listed, sessions, reader: true });
  }
  {
    const root = join(home, ".gemini");
    let listed: string[] = [];
    try {
      listed = listGeminiSessionsForProject(project, { root }).map((s) => s.sessionId);
    } catch {
      listed = [];
    }
    // Listing is the step that fails on the current .jsonl format; loading is
    // only attempted for listed sessions.
    const sessions = main("gemini").map((l) =>
      listed.includes(l.id) ? missing(l, "load-failed") : missing(l, "not-listed"),
    );
    out.push({ agent: "gemini", listed, sessions, reader: true });
  }
  out.push({
    agent: "antigravity",
    listed: [],
    sessions: main("antigravity").map((l) => missing(l, "no-reader")),
    reader: false,
  });
  if (ds.entireRepo) {
    const listed = (await listCheckpoints(ds.entireRepo)).map((c) => c.checkpointId);
    const sessions: LoadedSession[] = [];
    for (const l of main("entire")) {
      sessions.push(
        listed.includes(l.id) ? fromCheckpoint(l, await loadCheckpoint(ds.entireRepo, l.id)) : missing(l, "not-listed"),
      );
    }
    out.push({ agent: "entire", listed, sessions, reader: true });
  }
  {
    const root = join(home, ".amp");
    const sessions = main("amp").map((l) => {
      const files = listAmpThreadFiles(l.id, { root });
      if (files.length === 0) return missing(l, "not-listed");
      return {
        label: l,
        state: "loaded" as const,
        userEntries: [],
        toolCalls: files.length,
        files: files.map((f) => f.filePath),
        reverted: files.filter((f) => f.reverted).length,
      };
    });
    out.push({
      agent: "amp",
      listed: sessions.filter((s) => s.state === "loaded").map((s) => s.label.id),
      sessions,
      reader: true,
    });
  }
  return out;
}

export function sameText(a: string, b: string): boolean {
  return a.trim() === b.trim();
}

export function sameTime(a: string | undefined, b: string | undefined, toleranceMs = 1000): boolean {
  if (!a || !b) return false;
  return Math.abs(Date.parse(a) - Date.parse(b)) <= toleranceMs;
}
