import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const runningFromSource = fileURLToPath(import.meta.url).endsWith(".ts");

/** The tsx loader, needed when a child must import .ts files. */
export function tsxLoader(): string | null {
  try {
    const req = createRequire(import.meta.url);
    const pkg = req.resolve("tsx/package.json");
    const loader = join(dirname(pkg), "dist", "loader.mjs");
    return existsSync(loader) ? loader : null;
  } catch {
    return null;
  }
}

export interface ChildOptions {
  /** Fake home for the child (HOME and USERPROFILE) */
  home?: string;
  /** Load .ts modules (adds the tsx loader) */
  typescript?: boolean;
  timeoutMs?: number;
}

/** Run a job in src/evals/child, with HOME set to the dataset home. */
export function runChild<T>(job: Record<string, unknown>, opts: ChildOptions = {}): Promise<T> {
  const entry = join(here, runningFromSource ? "child.ts" : "child.js");
  const args: string[] = [];
  if (runningFromSource || opts.typescript) {
    const loader = tsxLoader();
    if (!loader) return Promise.reject(new Error("tsx is needed to load TypeScript sources; run npm install"));
    args.push("--import", loader);
  }
  args.push(entry);
  const env = { ...process.env };
  if (opts.home) {
    env.HOME = opts.home;
    env.USERPROFILE = opts.home;
  }
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { env, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), opts.timeoutMs ?? 120_000);
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0)
        return reject(new Error(`eval child failed (${code}): ${err.trim().split("\n").slice(-3).join(" ")}`));
      try {
        resolve(JSON.parse(out) as T);
      } catch {
        reject(new Error("eval child returned invalid JSON"));
      }
    });
    child.stdin.end(JSON.stringify(job));
  });
}
