#!/usr/bin/env node
/**
 * sheal-promise-hook <claude|codex|gemini> <prompt|stop|notify> [payload]
 *
 * The lean entry point the agent tools call. It loads only the recorder, reads
 * the hook payload from stdin (Codex notify: from the last argument), records
 * what it saw, and always exits 0: a broken recorder never blocks the agent.
 */

import { runHook } from "./hook.js";

/** Stop waiting for stdin after this long; a hook must not hang. */
const STDIN_TIMEOUT_MS = 2000;

function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return Promise.resolve("");
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    const done = () => resolve(Buffer.concat(chunks).toString("utf-8"));
    const timer = setTimeout(done, STDIN_TIMEOUT_MS);
    process.stdin.on("data", (c: Buffer) => chunks.push(c));
    process.stdin.on("end", () => {
      clearTimeout(timer);
      done();
    });
    process.stdin.on("error", () => {
      clearTimeout(timer);
      done();
    });
  });
}

async function main(): Promise<void> {
  const [agent = "", event = "", ...args] = process.argv.slice(2);
  try {
    const stdin = agent === "codex" && event === "notify" ? "" : await readStdin();
    const { stdout } = runHook(agent, event, { stdin, args });
    if (stdout) process.stdout.write(stdout);
  } catch (e) {
    if (process.env.SHEAL_PROMISES_DEBUG) process.stderr.write(`sheal-promise-hook: ${e instanceof Error ? e.message : String(e)}\n`);
    if (agent === "gemini") process.stdout.write("{}\n");
  }
}

main()
  .catch(() => {})
  .finally(() => {
    process.exitCode = 0;
    // stdin may still be open (the timeout path): do not wait for it.
    setImmediate(() => process.exit(0));
  });
