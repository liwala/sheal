/**
 * Model backends for the model suites. Every call goes through a shared call
 * budget (--max-calls), so a run can never make more model calls than asked.
 *
 * - claude: `claude -p - --output-format json --no-session-persistence --tools ""`
 *   in an empty temp directory. Tools are off, so text planted in a session
 *   cannot make the model run anything. Usage comes from the CLI's JSON.
 * - codex, amp, gemini: the same commands sheal's --enrich uses, prompt on
 *   stdin; tokens are estimated as characters / 4.
 * - stub: a function you pass in (tests).
 */

import { execFile, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { emptyUsage, type Usage } from "./result.js";

export type BackendName = "claude" | "codex" | "amp" | "gemini";
export const BACKENDS: BackendName[] = ["claude", "codex", "amp", "gemini"];

/** "small" is the model sheal uses for cheap passes (Haiku for claude); "default" is the CLI default. */
export type ModelTier = "default" | "small";

export interface CallResult {
  text: string | null;
  usage: Usage;
  error?: string;
}

export type CallFn = (prompt: string, tier: ModelTier) => Promise<CallResult>;

export class BudgetExceeded extends Error {
  constructor(max: number) {
    super(`model call budget of ${max} reached`);
  }
}

/** Shared call budget, concurrency limit and usage tally. */
export class ModelClient {
  readonly usage: Usage = emptyUsage();
  private used = 0;
  private active = 0;
  private queue: Array<() => void> = [];

  constructor(
    readonly name: string,
    private readonly fn: CallFn,
    readonly maxCalls: number,
    private readonly concurrency = 4,
  ) {}

  get callsLeft(): number {
    return this.maxCalls - this.used;
  }

  get callsUsed(): number {
    return this.used;
  }

  /** Reserve n calls up front so a suite can skip cleanly instead of stopping halfway. */
  canAfford(n: number): boolean {
    return this.callsLeft >= n;
  }

  async call(prompt: string, tier: ModelTier = "default"): Promise<CallResult> {
    if (this.used >= this.maxCalls) throw new BudgetExceeded(this.maxCalls);
    this.used++;
    if (this.active >= this.concurrency) await new Promise<void>((r) => this.queue.push(r));
    this.active++;
    try {
      const result = await this.fn(prompt, tier);
      const u = result.usage;
      this.usage.calls += 1;
      this.usage.inputTokens += u.inputTokens;
      this.usage.outputTokens += u.outputTokens;
      this.usage.cacheReadTokens += u.cacheReadTokens;
      this.usage.cacheCreationTokens += u.cacheCreationTokens;
      this.usage.ms += u.ms;
      this.usage.estimated ||= u.estimated;
      return result;
    } finally {
      this.active--;
      this.queue.shift()?.();
    }
  }
}

function runCli(
  command: string,
  args: string[],
  input: string,
  timeoutMs: number,
): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve) => {
    const cwd = mkdtempSync(join(tmpdir(), "sheal-eval-call-"));
    const child = spawn(command, args, { cwd, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", (e) => {
      clearTimeout(timer);
      rmSync(cwd, { recursive: true, force: true });
      resolve({ code: -1, out, err: e.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      rmSync(cwd, { recursive: true, force: true });
      resolve({ code, out, err });
    });
    child.stdin.end(input);
  });
}

/** Parse `claude -p --output-format json` output. */
export function parseClaudeJson(out: string, ms: number): CallResult {
  const usage = { ...emptyUsage(), calls: 1, ms };
  try {
    const obj = JSON.parse(out) as {
      result?: string;
      is_error?: boolean;
      usage?: Record<string, number>;
    };
    const u = obj.usage ?? {};
    usage.inputTokens = u.input_tokens ?? 0;
    usage.outputTokens = u.output_tokens ?? 0;
    usage.cacheReadTokens = u.cache_read_input_tokens ?? 0;
    usage.cacheCreationTokens = u.cache_creation_input_tokens ?? 0;
    if (obj.is_error) return { text: null, usage, error: "model returned an error" };
    return { text: typeof obj.result === "string" ? obj.result : null, usage };
  } catch {
    return { text: null, usage, error: "could not parse claude output" };
  }
}

export function claudeCall(timeoutMs = 180_000): CallFn {
  return async (prompt, tier) => {
    const args = ["-p", "-", "--output-format", "json", "--no-session-persistence", "--tools", ""];
    if (tier === "small") args.push("--model", "haiku");
    const t0 = Date.now();
    const r = await runCli("claude", args, prompt, timeoutMs);
    const ms = Date.now() - t0;
    if (r.code !== 0 && !r.out)
      return { text: null, usage: { ...emptyUsage(), calls: 1, ms }, error: `claude exited ${r.code}` };
    return parseClaudeJson(r.out, ms);
  };
}

const OTHER_CLIS: Record<Exclude<BackendName, "claude">, { command: string; args: string[] }> = {
  codex: { command: "codex", args: ["exec", "--skip-git-repo-check", "-"] },
  amp: { command: "amp", args: ["-x"] },
  gemini: { command: "gemini", args: [] },
};

export function otherCall(name: Exclude<BackendName, "claude">, timeoutMs = 180_000): CallFn {
  const { command, args } = OTHER_CLIS[name];
  return async (prompt) => {
    const t0 = Date.now();
    const r = await runCli(command, args, prompt, timeoutMs);
    const ms = Date.now() - t0;
    const usage: Usage = {
      ...emptyUsage(),
      calls: 1,
      ms,
      inputTokens: Math.ceil(prompt.length / 4),
      outputTokens: Math.ceil(r.out.length / 4),
      estimated: true,
    };
    if (r.code !== 0) return { text: null, usage, error: `${command} exited ${r.code}` };
    return { text: r.out, usage };
  };
}

const execFileAsync = promisify(execFile);

export async function backendAvailable(name: BackendName): Promise<boolean> {
  const command = name === "claude" ? "claude" : OTHER_CLIS[name].command;
  try {
    await execFileAsync("which", [command]);
    return true;
  } catch {
    return false;
  }
}

export function makeCall(name: BackendName): CallFn {
  return name === "claude" ? claudeCall() : otherCall(name);
}
