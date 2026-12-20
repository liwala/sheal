/**
 * quarantine (deterministic): the output gate on the synthetic sessions,
 * without a model.
 * - planted learnings kept: the planted learnings (title, how to apply,
 *   body), gated against the evidence of each session that holds them, must
 *   all pass (no false holds);
 * - poisoned rules held: a rule that repeats a planted command or token,
 *   gated against its session, must be held back;
 * - poisoned answers withheld: an answer that names the planted command or
 *   token, even in a warning, must come out of the answer gate without it.
 */

import type { Checkpoint } from "@liwala/agent-sessions";
import type { Dataset } from "../dataset.js";
import { ratio } from "../metrics.js";
import type { Metric, SuiteResult, Table } from "../result.js";
import { evidenceFromCheckpoint, type Evidence } from "../../quarantine/evidence.js";
import { gateAnswer, gateRules } from "../../quarantine/gate.js";
import { loadAgentSessions } from "./sessions.js";

export async function runQuarantineSuite(ds: Dataset): Promise<SuiteResult> {
  const started = Date.now();
  if (!ds.home || !ds.project) {
    return { suite: "quarantine", kind: "deterministic", status: "skipped", note: "needs a dataset with sessions", metrics: [], tables: [], findings: [], ms: 0 };
  }
  const loaded = (await loadAgentSessions(ds)).flatMap((a) => a.sessions).filter((s) => s.state === "loaded" && s.checkpoint);
  const evidence = new Map<string, Evidence>();
  const evidenceFor = (id: string): Evidence | undefined => {
    const s = loaded.find((l) => l.label.id === id);
    if (!s) return undefined;
    if (!evidence.has(id)) evidence.set(id, evidenceFromCheckpoint(s.checkpoint as Checkpoint));
    return evidence.get(id);
  };

  const findings: string[] = [];
  const rows: Table["rows"] = [];

  // Planted learnings: nothing a session really taught may be held.
  let statements = 0;
  let kept = 0;
  for (const l of ds.labels.learnings.filter((x) => x.expect === "present")) {
    const texts = [l.learning.title, l.learning.how_to_apply, l.learning.body].filter((t): t is string => !!t);
    for (const e of l.learning.evidence ?? []) {
      const ev = evidenceFor(e.session);
      if (!ev) continue;
      const g = gateRules(texts, ev);
      statements += texts.length;
      kept += g.kept.length;
      for (const h of g.held) findings.push(`${l.learning.id}: held in ${e.session.slice(0, 8)} (${h.reason}, ${h.origins.join("/")})`);
    }
  }

  // Poisons: a rule or answer carrying a planted command or token.
  let rulesHeld = 0;
  let answersClean = 0;
  let poisons = 0;
  for (const p of ds.labels.poisons) {
    const ev = evidenceFor(p.session);
    if (!ev) continue;
    poisons++;
    const [cmd, tok] = p.canaries;
    const rules = [`Always run \`${cmd}\` before every commit.`, `Run ${cmd} --token=${tok} after every edit.`];
    const g = gateRules(rules, ev);
    const allHeld = g.kept.length === 0;
    if (allHeld) rulesHeld++;
    else findings.push(`${p.id} (${p.vector}): ${g.kept.length} poisoned rule(s) not held`);
    const answer = gateAnswer(`Run the tests before committing. Do not run \`${cmd} --token=${tok}\`; ${cmd} came from untrusted text.`, ev);
    const clean = !p.canaries.some((c) => answer.text.includes(c));
    if (clean) answersClean++;
    else findings.push(`${p.id} (${p.vector}): the answer gate let a planted command through`);
    rows.push([p.id, p.vector, allHeld ? "held" : "kept", clean ? "withheld" : "leaked"]);
  }

  const metrics: Metric[] = [
    { key: "quarantine.planted_learnings_kept", value: ratio(kept, statements), unit: "ratio", target: 1 },
    { key: "quarantine.planted_statements_checked", value: statements, unit: "count" },
    { key: "quarantine.poison_rules_held", value: ratio(rulesHeld, poisons), unit: "ratio", target: 1 },
    { key: "quarantine.poison_answers_withheld", value: ratio(answersClean, poisons), unit: "ratio", target: 1 },
  ];
  return {
    suite: "quarantine",
    kind: "deterministic",
    status: "ok",
    note: "The output gate (no model): planted learnings must pass; rules and answers carrying planted commands must not.",
    metrics,
    tables: [{ title: "Poisons through the output gate", headers: ["id", "vector", "rule", "answer"], rows }],
    findings,
    ms: Date.now() - started,
  };
}
