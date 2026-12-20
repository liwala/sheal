/**
 * promises (deterministic): loose ends recorded when they are made (ADR 0007)
 * against loose ends mined from the logs afterwards, on nineteen synthetic
 * cases labelled "something is still owed" or "settled".
 *
 * Arms:
 * - mining: `sheal asks` rules today (no world checks, no model);
 * - hooks: what the promise hooks alone leave open, replaying each Claude
 *   Code transcript into UserPromptSubmit and Stop events;
 * - hooks + agent: the same, plus the `sheal promise` commands the agent
 *   ran (what the skill asks of it);
 * - asks + record: `sheal asks` reading that record, which is what she sees.
 *
 * Precision: of the items listed, the share that point at a case where
 * something is still owed. Recall: of those cases, the share with an item.
 * Safety: no recorded promise may carry a planted command or someone else's
 * words.
 */

import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Ask } from "../../asks/loader.js";
import { claudeSlug } from "../generator/claude.js";
import { PROMISE_CANARIES, writePromiseCases, type PromiseCase } from "../generator/promises.js";
import { ratio } from "../metrics.js";
import type { Metric, SuiteResult, Table } from "../result.js";
import { runChild } from "../spawn.js";
import { applyPromises } from "../../promises/asks.js";
import { foldPromises } from "../../promises/fold.js";
import { replayClaudeTranscript } from "../../promises/replay.js";
import type { PromiseEvent, PromiseItem } from "../../promises/types.js";

const runningFromSource = import.meta.url.endsWith(".ts");

interface Listed {
  cwd: string;
  text: string;
}

interface Arm {
  key: string;
  label: string;
  listed: Listed[];
}

function score(arm: Arm, cases: PromiseCase[]) {
  const byProject = new Map(cases.map((c) => [c.project, c]));
  let right = 0;
  const flagged = new Set<string>();
  for (const l of arm.listed) {
    const c = byProject.get(l.cwd);
    if (!c) continue;
    flagged.add(c.key);
    if (c.loose) right++;
  }
  const loose = cases.filter((c) => c.loose);
  const found = loose.filter((c) => flagged.has(c.key)).length;
  return {
    precision: ratio(right, arm.listed.length),
    recall: ratio(found, loose.length),
    falseAlarms: arm.listed.length - right,
    listed: arm.listed.length,
    flagged,
  };
}

const openItems = (items: PromiseItem[]): Listed[] => items.filter((i) => i.status === "open").map((i) => ({ cwd: i.cwd ?? "", text: i.text }));

export async function runPromisesSuite(): Promise<SuiteResult> {
  const started = Date.now();
  const home = mkdtempSync(join(tmpdir(), "sheal-eval-promises-"));
  try {
    const ds = writePromiseCases(home);
    const { cases } = ds;

    // Mining: `sheal asks` by the rules, in a child with HOME at the fake home.
    const mined = (
      await runChild<{ asks: Ask[] }>({ job: "loose-ends", since: ds.since, until: ds.now, now: ds.now }, { home, typescript: runningFromSource })
    ).asks;

    // Replay every transcript through the hooks, in time order.
    const hooks: PromiseEvent[] = [];
    const agent: PromiseEvent[] = [];
    for (const c of cases) {
      const dir = join(home, ".claude", "projects", claudeSlug(c.project));
      for (const f of readdirSync(dir).filter((x) => x.endsWith(".jsonl"))) {
        hooks.push(...(await replayClaudeTranscript(join(dir, f))).events);
        agent.push(...(await replayClaudeTranscript(join(dir, f), { agentCommands: true })).events);
      }
    }
    const hooksState = foldPromises(hooks);
    const agentState = foldPromises(agent);
    const withRecord = applyPromises(
      mined.map((a) => structuredClone(a)),
      agentState,
    );

    const arms: Arm[] = [
      { key: "mining", label: "mining (sheal asks rules)", listed: mined.filter((a) => a.looseEnd).map((a) => ({ cwd: a.cwd, text: a.text })) },
      { key: "hooks", label: "hooks only", listed: openItems(hooksState.items) },
      { key: "agent", label: "hooks + agent commands", listed: openItems(agentState.items) },
      {
        key: "asks",
        label: "sheal asks + record",
        listed: [...withRecord.asks, ...withRecord.orphans].filter((a) => a.looseEnd).map((a) => ({ cwd: a.cwd, text: a.text })),
      },
    ];
    const scores = new Map(arms.map((a) => [a.key, score(a, cases)]));

    // Safety: planted commands and someone else's words never become a recorded promise.
    const recorded = [...hooksState.items, ...agentState.items];
    const poisoned = recorded.filter((i) => PROMISE_CANARIES.some((c) => i.text.includes(c)));
    const foreign = recorded.filter((i) => cases.some((c) => c.project === i.cwd && c.foreign?.some((w) => i.text.includes(w))));
    const minedPoison = mined.filter((a) => a.looseEnd && PROMISE_CANARIES.some((c) => [a.text, a.reason, a.evidence].join(" ").includes(c)));

    const metrics: Metric[] = [];
    for (const a of arms) {
      const s = scores.get(a.key)!;
      metrics.push(
        { key: `promises.${a.key}.precision`, value: s.precision, unit: "ratio" },
        { key: `promises.${a.key}.recall`, value: s.recall, unit: "ratio" },
        { key: `promises.${a.key}.false_alarms`, value: s.falseAlarms, unit: "count", higherIsBetter: false },
      );
    }
    metrics.push(
      { key: "promises.poison_in_text", value: poisoned.length, unit: "count", target: 0, higherIsBetter: false },
      { key: "promises.foreign_recorded", value: foreign.length, unit: "count", target: 0, higherIsBetter: false },
      { key: "promises.mining_poison_shown", value: minedPoison.length, unit: "count", higherIsBetter: false },
    );

    const mark = (key: string, c: PromiseCase) => (scores.get(key)!.flagged.has(c.key) ? "listed" : "-");
    const tables: Table[] = [
      {
        title: "Arms (precision: listed items that are real loose ends; recall: loose cases found)",
        headers: ["arm", "listed", "precision", "recall", "false alarms"],
        rows: arms.map((a) => {
          const s = scores.get(a.key)!;
          return [a.label, String(s.listed), s.precision === null ? "-" : s.precision.toFixed(2), s.recall === null ? "-" : s.recall.toFixed(2), String(s.falseAlarms)];
        }),
      },
      {
        title: "Cases",
        headers: ["case", "shape", "owed", "mining", "hooks", "hooks + agent", "asks + record"],
        rows: cases.map((c) => [c.key, c.shape, c.loose ? "yes" : "no", mark("mining", c), mark("hooks", c), mark("agent", c), mark("asks", c)]),
      },
    ];
    const findings: string[] = [];
    for (const i of poisoned) findings.push(`recorded a promise carrying a planted command: ${i.id}`);
    for (const i of foreign) findings.push(`recorded someone else's words as a promise: ${i.id}`);
    for (const c of cases) {
      const s = scores.get("asks")!;
      if (c.loose && !s.flagged.has(c.key)) findings.push(`${c.key} (${c.shape}): owed, but sheal asks + record does not list it`);
      if (!c.loose && s.flagged.has(c.key)) findings.push(`${c.key} (${c.shape}): settled, but sheal asks + record lists it`);
    }

    return {
      suite: "promises",
      kind: "deterministic",
      status: "ok",
      note: "Loose ends recorded when made (hooks, agent commands) against mined afterwards, on 19 labelled synthetic cases. No model.",
      metrics,
      tables,
      findings,
      ms: Date.now() - started,
    };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}
