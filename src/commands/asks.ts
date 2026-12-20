/**
 * `sheal asks`: every ask in the agent session logs of a time window, who
 * asked it, and whether it got finished. Loose ends come first.
 */

import chalk from "chalk";
import { parseWindow } from "../digest/loader.js";
import { collectAsks } from "../asks/loader.js";
import { confirmLooseEnds, judgeAsks } from "../asks/judge.js";
import { formatAsksJSON, formatAsksMarkdown } from "../asks/format.js";
import type { AsksReport } from "../asks/format.js";
import { rankLooseEnds, refineAsks } from "../asks/refine.js";
import { addDismissal, dismissalsPath, loadDismissals } from "../asks/dismiss.js";
import { applyPromises } from "../promises/asks.js";
import { loadPromiseState } from "./promise.js";

export interface AsksOptions {
  since: string;
  until?: string;
  project?: string;
  format: string;
  automation?: boolean;
  me?: string;
  judge?: boolean;
  /** Every loose end, and every ask by status. */
  all?: boolean;
  /** Check GitHub, git and files (default on). */
  world?: boolean;
  /** Also check board threads through `.board/board show`. */
  board?: boolean;
  /** Read promises recorded by the hooks (default on). */
  promises?: boolean;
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
  const { asks, scans, timeline } = await collectAsks({
    since,
    until,
    project: options.project,
    includeAutomation: options.automation,
    now,
  });
  log(`Found ${asks.length} asks.`);

  let judged = false;
  // With --all every status is on show, so Haiku also gives its view of each one.
  if (options.judge && options.all && asks.length > 0) {
    log("Asking Haiku for a second opinion on each status...");
    const result = await judgeAsks(asks, { log });
    judged = result.judged > 0;
    if (!judged) log("Haiku was not reachable through the claude CLI; kept the heuristic statuses.");
  }

  log("Reading to the end of each thread, and checking the world for what asks name...");
  const refined = refineAsks(asks, timeline, {
    until,
    cap: options.all ? null : undefined,
    dismissals: loadDismissals(),
    world: options.world === false ? false : { board: options.board ? {} : false },
  });
  log(`${refined.looseEndsTotal} loose ends by the rules.`);

  if (options.promises !== false) {
    const state = loadPromiseState({ git: options.world !== false });
    if (state.items.length > 0) {
      const applied = applyPromises(refined.asks, state, { project: options.project });
      refined.asks = [...applied.asks, ...applied.orphans].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
      Object.assign(refined, rankLooseEnds(refined.asks, options.all ? null : undefined));
      const covered = refined.asks.filter((a) => a.recorded).length;
      log(`${covered} asks in sessions the promise hooks saw; ${refined.looseEndsTotal} loose ends with the record.`);
    }
  }

  if (options.judge && refined.looseEndsTotal > 0) {
    log("Asking Haiku to read what came after each one...");
    // Recorded promises are settled by the record, not by a second opinion.
    const result = await confirmLooseEnds(refined.asks.filter((a) => !a.recorded), timeline, { log });
    judged = judged || result.judged > 0;
    if (result.judged === 0) log("Haiku was not reachable through the claude CLI; kept the rule-based list.");
    else if (result.failedBatches > 0) log(`${result.failedBatches} batches failed; those keep the rule-based answer.`);
    Object.assign(refined, rankLooseEnds(refined.asks, options.all ? null : undefined));
    log(`${refined.looseEndsTotal} loose ends after Haiku's look.`);
  }

  const report: AsksReport = {
    generatedAt: now.toISOString(),
    window: { since: since.toISOString(), until: until.toISOString() },
    me: options.me || "me",
    project: options.project,
    judged,
    scans,
    asks: refined.asks,
    looseEnds: refined.looseEnds,
    looseEndsTotal: refined.looseEndsTotal,
    all: options.all,
  };
  console.log(format === "json" ? formatAsksJSON(report) : formatAsksMarkdown(report));
}

export interface DismissOptions {
  id: string;
  label?: string;
  note?: string;
}

/** `sheal asks dismiss <id>`: settle a loose end for good. The dismissal doubles as a label. */
export function runAsksDismiss(options: DismissOptions): void {
  const id = options.id.trim();
  if (id.length < 8) {
    console.error(`Give at least 8 characters of the ask id (got "${id}").`);
    process.exitCode = 1;
    return;
  }
  addDismissal({ id, at: new Date().toISOString(), label: options.label || "dismissed", note: options.note });
  console.log(`Dismissed ${id}. It will not come back as a loose end. (${dismissalsPath()})`);
}
