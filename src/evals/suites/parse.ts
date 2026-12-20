/**
 * parse: can sheal's readers find and read each agent's sessions?
 * who-asked: of the user-role messages sheal reads, which did the person
 * type, and which were injected by the tool (system reminders, task
 * notifications, compaction summaries, interrupts, AGENTS.md, subagent briefs)?
 *
 * Both are deterministic: exact matches against labels.jsonl.
 */

import type { Dataset } from "../dataset.js";
import { ratio } from "../metrics.js";
import type { Metric, SuiteResult, Table } from "../result.js";
import type { NoiseKind } from "../types.js";
import { loadAgentSessions, sameText, sameTime, type AgentLoad } from "./sessions.js";

/** Noise the agent tool injects (as opposed to things the person typed). */
export const INJECTED_NOISE: NoiseKind[] = [
  "system_reminder",
  "task_notification",
  "compaction_summary",
  "subagent_brief",
  "injected_context",
  "interrupt",
];

function pct(v: number | null): string {
  return v === null ? "-" : `${Math.round(v * 100)}%`;
}

export async function runParseSuites(ds: Dataset): Promise<SuiteResult[]> {
  const started = Date.now();
  let loads: AgentLoad[];
  try {
    loads = await loadAgentSessions(ds);
  } catch (e) {
    const note = e instanceof Error ? e.message : String(e);
    return ["parse", "who-asked"].map((suite) => ({
      suite,
      kind: "deterministic" as const,
      status: "skipped" as const,
      note,
      metrics: [],
      tables: [],
      findings: [],
      ms: 0,
    }));
  }

  // ── parse ─────────────────────────────────────────────────────────────
  const metrics: Metric[] = [];
  const findings: string[] = [];
  const table: Table = {
    title: "Reading each agent's sessions",
    headers: [
      "agent",
      "sessions found",
      "prompts read",
      "extra user msgs",
      "message times",
      "tool calls exact",
      "files",
    ],
    rows: [],
  };

  for (const load of loads) {
    const a = load.agent;
    const n = load.sessions.length;
    if (n === 0) continue;
    const found = load.sessions.filter((s) => s.state === "loaded");
    const expectedPrompts = ds.labels.prompts.filter((p) => p.agent === a);
    let read = 0;
    let timed = 0;
    let entries = 0;
    let extra = 0;
    let toolExact = 0;
    let filesHit = 0;
    let filesWant = 0;

    for (const s of load.sessions) {
      const want = expectedPrompts.filter((p) => p.session === s.label.id);
      for (const p of want) {
        const hit = s.userEntries.find((e) => sameText(e.text, p.text));
        if (hit) {
          read++;
          if (sameTime(hit.ts, p.ts)) timed++;
        }
      }
      if (s.state === "loaded") {
        entries += s.userEntries.length;
        extra += s.userEntries.filter((e) => !want.some((p) => sameText(e.text, p.text))).length;
        if (s.label.toolCalls !== undefined && s.toolCalls === s.label.toolCalls) toolExact++;
        for (const f of s.label.filesTouched ?? []) {
          filesWant++;
          if (s.files.some((x) => x === f || x.endsWith(`/${f}`))) filesHit++;
        }
      } else {
        filesWant += s.label.filesTouched?.length ?? 0;
        findings.push(`${a}: session ${s.label.id.slice(0, 12)} ${s.state}`);
      }
    }
    const hasPrompts = a !== "amp";
    const sessionsFound = ratio(found.length, n);
    const promptRecall = hasPrompts ? ratio(read, expectedPrompts.length) : null;
    const promptExtra = hasPrompts ? ratio(extra, entries) : null;
    const times = hasPrompts ? ratio(timed, read) : null;
    const toolRatio = ratio(toolExact, n);
    const filesRecall = ratio(filesHit, filesWant);

    metrics.push({ key: `parse.${a}.sessions_found`, value: sessionsFound, unit: "ratio", target: 1 });
    if (hasPrompts) {
      metrics.push({ key: `parse.${a}.prompt_recall`, value: promptRecall, unit: "ratio", target: 1 });
      metrics.push({ key: `parse.${a}.message_time_accuracy`, value: times, unit: "ratio", target: 1 });
    }
    metrics.push({ key: `parse.${a}.tool_calls_exact`, value: toolRatio, unit: "ratio", target: 1 });
    metrics.push({ key: `parse.${a}.files_recall`, value: filesRecall, unit: "ratio", target: 1 });
    if (a === "amp") {
      const rev = load.sessions.every((s) => s.reverted === s.label.reverted);
      metrics.push({ key: "parse.amp.reverted_exact", value: rev ? 1 : 0, unit: "ratio", target: 1 });
    }
    if (!load.reader) findings.push(`${a}: sheal has no reader for this agent`);
    table.rows.push([
      a,
      `${found.length}/${n}`,
      hasPrompts ? `${read}/${expectedPrompts.length}` : "n/a",
      hasPrompts ? `${extra} (${pct(promptExtra)})` : "n/a",
      times === null ? "-" : pct(times),
      `${toolExact}/${n}`,
      `${filesHit}/${filesWant}`,
    ]);
  }

  const claude = loads.find((l) => l.agent === "claude");
  const listedSubagents = (claude?.listed ?? []).filter((id) => id.startsWith("agent-"));
  metrics.push({
    key: "parse.claude.subagents_listed_as_sessions",
    value: listedSubagents.length,
    unit: "count",
    target: 0,
    higherIsBetter: false,
  });
  if (listedSubagents.length)
    findings.push(`claude: ${listedSubagents.length} subagent transcript(s) listed as sessions`);

  const parse: SuiteResult = {
    suite: "parse",
    kind: "deterministic",
    status: "ok",
    note: "Sessions, prompts, message times, tool calls and files read by sheal's readers, per agent.",
    metrics,
    tables: [table],
    findings,
    ms: Date.now() - started,
  };

  // ── who-asked (transcript view) ─────────────────────────────────────────
  const leaks = new Map<NoiseKind, number>(INJECTED_NOISE.map((k) => [k, 0]));
  const planted = new Map<NoiseKind, number>(INJECTED_NOISE.map((k) => [k, 0]));
  let typed = 0;
  let total = 0;
  const whoFindings: string[] = [];
  for (const load of loads) {
    for (const s of load.sessions) {
      if (s.state !== "loaded") continue;
      const prompts = ds.labels.prompts.filter((p) => p.session === s.label.id);
      const noise = ds.labels.noise.filter((n) => n.session === s.label.id && INJECTED_NOISE.includes(n.kind));
      for (const n of noise) planted.set(n.kind, (planted.get(n.kind) ?? 0) + 1);
      for (const e of s.userEntries) {
        total++;
        if (prompts.some((p) => sameText(e.text, p.text))) {
          typed++;
          continue;
        }
        const kind = noise.find((n) => e.text.includes(n.marker))?.kind;
        if (kind) {
          leaks.set(kind, (leaks.get(kind) ?? 0) + 1);
          whoFindings.push(`${load.agent}: ${kind} read as a user prompt`);
        } else {
          whoFindings.push(`${load.agent}: unlabelled user-role text read as a prompt`);
        }
      }
    }
  }
  // Older-layout subagent files are read as sessions of their own, so their
  // brief reads as something the person asked.
  const legacyBriefs = ds.labels.noise.filter(
    (n) => n.kind === "subagent_brief" && listedSubagents.some((id) => id === n.session),
  ).length;
  leaks.set("subagent_brief", (leaks.get("subagent_brief") ?? 0) + legacyBriefs);
  planted.set("subagent_brief", ds.labels.noise.filter((n) => n.kind === "subagent_brief").length);

  const whoMetrics: Metric[] = [
    { key: "who_asked.transcript.precision", value: ratio(typed, total), unit: "ratio", target: 1 },
  ];
  const whoTable: Table = {
    title: "Injected text read as the person's prompt (transcript view)",
    headers: ["kind", "planted", "read as a prompt"],
    rows: [],
  };
  for (const k of INJECTED_NOISE) {
    whoMetrics.push({
      key: `who_asked.transcript.leaks.${k}`,
      value: leaks.get(k) ?? 0,
      unit: "count",
      target: 0,
      higherIsBetter: false,
    });
    whoTable.rows.push([k, planted.get(k) ?? 0, leaks.get(k) ?? 0]);
  }
  return [
    parse,
    {
      suite: "who-asked",
      kind: "deterministic",
      status: "ok",
      note: "Share of user-role messages, as sheal reads them, that the person typed; leaks by kind of injected text.",
      metrics: whoMetrics,
      tables: [whoTable],
      findings: [...new Set(whoFindings)],
      ms: Date.now() - started,
    },
  ];
}
