/**
 * `sheal asks`: every ask in the agent session logs of a time window, who
 * asked it, and whether it got finished. Loose ends come first.
 */

import chalk from "chalk";
import { parseWindow } from "../digest/loader.js";
import { collectAsks } from "../asks/loader.js";
import { judgeAsks } from "../asks/judge.js";
import { formatAsksJSON, formatAsksMarkdown } from "../asks/format.js";
import type { AsksReport } from "../asks/format.js";

export interface AsksOptions {
  since: string;
  until?: string;
  project?: string;
  format: string;
  automation?: boolean;
  me?: string;
  judge?: boolean;
}

export async function runAsks(options: AsksOptions): Promise<void> {
  const log = (msg: string) => console.error(chalk.gray(msg));
  const now = new Date();

  const since = parseWindow(options.since, now);
  if (!since) {
    console.error(`Invalid value for --since: "${options.since}" (try 7d, 24h, 2w, "7 days" or 2026-01-15)`);
    process.exitCode = 1;
    return;
  }
  let until = now;
  if (options.until) {
    const parsed = parseWindow(options.until, now);
    if (!parsed) {
      console.error(`Invalid value for --until: "${options.until}"`);
      process.exitCode = 1;
      return;
    }
    until = parsed;
  }
  const format = options.format === "md" ? "markdown" : options.format;
  if (format !== "markdown" && format !== "json") {
    console.error(`Invalid value for --format: "${options.format}" (markdown or json)`);
    process.exitCode = 1;
    return;
  }

  log(`Scanning agent sessions for asks since ${since.toISOString().slice(0, 16).replace("T", " ")} UTC...`);
  const { asks, scans } = await collectAsks({
    since,
    until,
    project: options.project,
    includeAutomation: options.automation,
    now,
  });
  log(`Found ${asks.length} asks.`);

  let judged = false;
  if (options.judge && asks.length > 0) {
    log("Asking Haiku for a second opinion on each status...");
    const result = await judgeAsks(asks, { log });
    judged = result.judged > 0;
    if (!judged) log("Haiku was not reachable through the claude CLI; kept the heuristic statuses.");
    else if (result.failedBatches > 0) log(`${result.failedBatches} batches failed; those asks keep heuristic statuses.`);
  }

  const report: AsksReport = {
    generatedAt: now.toISOString(),
    window: { since: since.toISOString(), until: until.toISOString() },
    me: options.me || "me",
    project: options.project,
    judged,
    scans,
    asks,
  };
  console.log(format === "json" ? formatAsksJSON(report) : formatAsksMarkdown(report));
}
