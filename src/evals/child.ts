/**
 * Child-process entry for the parts of sheal that read the home directory
 * directly (the digest loader, `sheal asks`). The parent starts this with
 * HOME pointed at the dataset's fake home, sends a job as JSON on stdin and
 * reads the JSON result from stdout. Nothing here calls a model.
 */

import { pathToFileURL } from "node:url";

interface DigestJob {
  job: "digest";
  since: string;
  until: string;
}

interface AsksJob {
  job: "asks";
  /** Path to the asks loader module (loader.js or loader.ts) */
  loader: string;
  since: string;
  until: string;
  now: string;
  includeAutomation?: boolean;
}

type Job = DigestJob | AsksJob;

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf-8");
}

async function run(job: Job): Promise<unknown> {
  if (job.job === "digest") {
    const { loadSessionsInWindow } = await import("../digest/loader.js");
    const result = loadSessionsInWindow({ since: new Date(job.since), until: new Date(job.until) });
    return { prompts: result.prompts, sessionCount: result.sessionCount };
  }
  const mod = (await import(pathToFileURL(job.loader).href)) as {
    collectAsks: (opts: Record<string, unknown>) => Promise<{ asks: unknown[] } | unknown[]>;
  };
  const result = await mod.collectAsks({
    since: new Date(job.since),
    until: new Date(job.until),
    now: new Date(job.now),
    includeAutomation: job.includeAutomation ?? false,
  });
  return { asks: Array.isArray(result) ? result : result.asks };
}

const job = JSON.parse(await readStdin()) as Job;
const out = await run(job);
process.stdout.write(JSON.stringify(out));
