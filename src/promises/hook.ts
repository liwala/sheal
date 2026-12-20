/**
 * Hook adapters: each agent tool's hook payload becomes a recorder call.
 *
 * | agent  | her prompt                         | end of a turn                              |
 * | claude | UserPromptSubmit {prompt, source}  | Stop {last_assistant_message, transcript}  |
 * | codex  | UserPromptSubmit {prompt}          | Stop {last_assistant_message}              |
 * |        | notify (argv): input-messages      | notify: last-assistant-message             |
 * | gemini | BeforeAgent {prompt}               | AfterAgent {prompt_response}               |
 *
 * Fast and fail-open: no network, no model, no child process, bounded reads.
 * The caller swallows every error and always exits 0. The only output is the
 * context block on her prompts (Claude Code and Codex add plain stdout to the
 * agent's context) and `{}` for Gemini CLI, which wants JSON.
 */

import { foldPromises } from "./fold.js";
import { findRepo, readHead } from "./git.js";
import { contextFor, recordPrompt, recordStop, type Where } from "./recorder.js";
import { appendEvents, promisesPath, readEvents } from "./store.js";
import { readClaudeTurn } from "./transcript.js";
import type { AddEvent, PromiseEvent } from "./types.js";

export type HookAgent = "claude" | "codex" | "gemini";
export type HookEvent = "prompt" | "stop" | "notify";

const AGENT_NAME: Record<HookAgent, string> = { claude: "claude-code", codex: "codex", gemini: "gemini" };
/** Enough of the store to know this session's recent past. */
export const CONTEXT_TAIL_BYTES = 256 * 1024;

export interface HookOptions {
  stdin: string;
  /** Extra arguments after the event (Codex notify passes its payload here). */
  args?: string[];
  now?: Date;
  storePath?: string;
  env?: NodeJS.ProcessEnv;
}

type Payload = Record<string, unknown>;

function str(x: unknown): string | undefined {
  return typeof x === "string" && x ? x : undefined;
}

function parse(text: string): Payload | undefined {
  if (!text.trim()) return undefined;
  const p = JSON.parse(text) as unknown;
  return p && typeof p === "object" && !Array.isArray(p) ? (p as Payload) : undefined;
}

function where(agent: HookAgent, session: string, cwd: string | undefined, at: Date): Where {
  const repo = findRepo(cwd);
  return { agent: AGENT_NAME[agent], session, cwd, repo, head: readHead(repo), at: at.toISOString() };
}

function onPrompt(w: Where, prompt: string, source: string | undefined, opts: HookOptions, withContext: boolean): string {
  const path = opts.storePath ?? promisesPath();
  const events = recordPrompt({ ...w, prompt, source });
  let context: string | null = null;
  const env = opts.env ?? process.env;
  if (withContext && env.SHEAL_PROMISES_CONTEXT !== "0" && (!source || source === "user")) {
    const recent = readEvents(path, { tailBytes: CONTEXT_TAIL_BYTES });
    const firstPrompt = !recent.some((e) => "session" in e && e.session === w.session);
    const made = events.filter((e): e is AddEvent => e.op === "add");
    context = contextFor(w, foldPromises(recent), { firstPrompt, made });
  }
  appendEvents(events, path);
  return context ? `${context}\n` : "";
}

function onStop(w: Where, lastMessage: string, transcript: string | undefined, agent: HookAgent, opts: HookOptions): void {
  let last = lastMessage;
  let turnSpans;
  if (agent === "claude" && transcript) {
    const turn = readClaudeTurn(transcript);
    if (turn) {
      turnSpans = turn.spans;
      if (!last) last = turn.lastText ?? "";
    }
  }
  const events: PromiseEvent[] = recordStop({ ...w, lastMessage: last, turnSpans });
  appendEvents(events, opts.storePath ?? promisesPath());
}

/** Run one hook. Returns what to print on stdout. Throws on bad input; the entry point swallows it. */
export function runHook(agent: string, event: string, opts: HookOptions): { stdout: string } {
  const now = opts.now ?? new Date();
  if (agent !== "claude" && agent !== "codex" && agent !== "gemini") return { stdout: "" };
  const quiet = agent === "gemini" ? "{}\n" : "";

  if (agent === "codex" && event === "notify") {
    // Legacy notify: one JSON argument, fired when a turn completes.
    const p = parse(opts.args?.[opts.args.length - 1] ?? "");
    if (!p || p.type !== "agent-turn-complete") return { stdout: "" };
    const session = str(p["thread-id"]) ?? str(p["turn-id"]) ?? "codex";
    const cwd = str(p.cwd);
    const inputs = Array.isArray(p["input-messages"]) ? (p["input-messages"] as unknown[]).filter((m): m is string => typeof m === "string") : [];
    // Her prompts came before the reply: stamp them just before it, in order.
    inputs.forEach((m, i) => onPrompt(where("codex", session, cwd, new Date(now.getTime() - (inputs.length - i))), m, undefined, opts, false));
    onStop(where("codex", session, cwd, now), str(p["last-assistant-message"]) ?? "", undefined, "codex", opts);
    return { stdout: "" };
  }

  const p = parse(opts.stdin);
  if (!p) return { stdout: quiet };
  const session = str(p.session_id) ?? str((opts.env ?? process.env).GEMINI_SESSION_ID);
  if (!session) return { stdout: quiet };
  const w = where(agent, session, str(p.cwd), now);

  if (event === "prompt") {
    const prompt = str(p.prompt);
    if (!prompt) return { stdout: quiet };
    const out = onPrompt(w, prompt, str(p.source), opts, agent !== "gemini");
    return { stdout: agent === "gemini" ? quiet : out };
  }
  if (event === "stop") {
    const last = str(p.last_assistant_message) ?? str(p.prompt_response) ?? "";
    onStop(w, last, str(p.transcript_path), agent, opts);
    return { stdout: quiet };
  }
  return { stdout: quiet };
}
