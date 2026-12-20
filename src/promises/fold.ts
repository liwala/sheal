/**
 * The state of every promise, from the event log. Deterministic: the same
 * events give the same state. The rules use the turn structure and evidence
 * anchored on the promise (its id, a reference it names), never topic
 * similarity:
 *
 * - an `ask` is settled by the end of its turn: done, or superseded by the
 *   promise the agent made at that end; a prompt before the turn ended
 *   supersedes it (she moved on);
 * - `later` items and agent promises stay open until closed: explicitly, by a
 *   later turn that names their id or reports a reference they name done (same
 *   repo), or, for "I'll report back", by the next end of a turn in the session;
 * - "never mind" right after a turn drops what that turn left open.
 */

import { tokenize } from "../asks/topic.js";
import type { AddEvent, PromiseEvent, PromiseItem, PromiseState, TurnEvent } from "./types.js";

interface SessionRun {
  /** Asks of the turn in progress. */
  pending: string[];
  /** What the latest turn made or settled: what "never mind" drops. */
  lastTurn: string[];
}

function shortSha(sha: string | undefined): string {
  return (sha ?? "").slice(0, 12);
}

/** An open agent promise about its next bit of work: not for later, not to someone else, not a report-back. */
function isNextWork(it: PromiseItem): boolean {
  return it.status === "open" && it.by === "agent" && it.kind === "promise" && it.via === "hook" && !it.lasting && !it.reportBack;
}

/** Words a promise and a report share, allowing "wire" to meet "wired". */
function wordMatch(a: string, b: string): boolean {
  if (a === b) return true;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  return short.length >= 4 && long.startsWith(short) && long.length - short.length <= 3;
}

/** The report names the promise: at least two of its words, and at least half of them. */
function sameWords(promise: string, report: string[]): boolean {
  const words = [...tokenize(promise)].filter((w) => !w.startsWith("#") && !/^(?:step|steps)$/.test(w));
  if (words.length < 2) return false;
  const shared = words.filter((w) => report.some((r) => wordMatch(w, r))).length;
  return shared >= 2 && shared * 2 >= words.length;
}

function sameRepo(a: PromiseItem, e: { repo?: string; cwd?: string }): boolean {
  if (a.repo || e.repo) return a.repo === e.repo;
  return !!a.cwd && a.cwd === e.cwd;
}

export function foldPromises(events: PromiseEvent[]): PromiseState {
  // Stable: events with the same time keep their order in the log (a turn's adds come before the turn).
  const ordered = events.map((e, i) => ({ e, i })).sort((x, y) => x.e.at.localeCompare(y.e.at) || x.i - y.i);
  const items = new Map<string, PromiseItem>();
  const runs = new Map<string, SessionRun>();
  const sessions = new Map<string, string>();
  /** Repo and cwd of each session, for reference matching from its turns. */
  const where = new Map<string, { repo?: string; cwd?: string }>();

  const run = (s: string): SessionRun => {
    let r = runs.get(s);
    if (!r) runs.set(s, (r = { pending: [], lastTurn: [] }));
    return r;
  };
  const close = (it: PromiseItem, status: PromiseItem["status"], at: string, by: PromiseItem["closedBy"], evidence?: string, supersededBy?: string) => {
    it.status = status;
    it.closedAt = at;
    it.closedBy = by;
    it.evidence = evidence;
    if (supersededBy) it.supersededBy = supersededBy;
    else delete it.supersededBy;
  };
  const isOpen = (id: string) => items.get(id)?.status === "open";

  for (const { e } of ordered) {
    if ("session" in e && e.session && !sessions.has(e.session)) sessions.set(e.session, e.at);

    if (e.op === "add") {
      if (items.has(e.id)) continue;
      const it = toItem(e);
      items.set(e.id, it);
      if (!e.session) continue;
      if (!where.has(e.session)) where.set(e.session, { repo: e.repo, cwd: e.cwd });
      const r = run(e.session);
      if (e.kind === "ask") {
        for (const id of r.pending) {
          const p = items.get(id);
          if (p?.status === "open") close(p, "superseded", e.at, "rule", "you sent another prompt before the turn ended", e.id);
        }
        // The agent's next bit of work, when she moves on to something else instead.
        for (const id of r.lastTurn) {
          const p = items.get(id);
          if (p && isNextWork(p)) close(p, "superseded", e.at, "rule", "you moved on to a new ask", e.id);
        }
        r.pending = [e.id];
        r.lastTurn = [e.id];
      } else if (e.kind === "later" && e.via === "hook") {
        r.lastTurn.push(e.id);
      }
      continue;
    }

    if (e.op === "turn") {
      settleTurn(e);
      continue;
    }

    if (e.op === "drop-turn") {
      const r = run(e.session);
      const said = e.text ? `you said: "${e.text.slice(0, 60)}"` : "you said never mind";
      for (const id of new Set([...r.lastTurn, ...r.pending])) {
        const it = items.get(id);
        if (it?.status === "open") close(it, "dropped", e.at, "me", said);
      }
      r.pending = [];
      r.lastTurn = [];
      continue;
    }

    const it = items.get(e.id);
    if (!it) continue;
    if (e.op === "done") close(it, "done", e.at, e.by ?? "me", e.evidence ?? e.note);
    else if (e.op === "drop") close(it, "dropped", e.at, e.by ?? "me", e.note ?? e.evidence);
    else close(it, "superseded", e.at, e.by ?? "me", e.note ?? e.evidence, e.supersededBy);
  }

  function settleTurn(e: TurnEvent): void {
    const r = run(e.session);
    const promised = (e.promised ?? []).filter((id) => items.has(id));
    const settled: string[] = [];

    // No new ask since the last turn ("ok", "go", a wake-up): the agent went on with what it said it would do next.
    if (r.pending.length === 0) {
      for (const id of r.lastTurn) {
        const it = items.get(id);
        if (it && isNextWork(it) && !promised.includes(id)) close(it, "done", e.at, "rule", `the agent went on at ${e.at.slice(0, 16)}, with no new ask in between`);
      }
    }

    for (const id of r.pending) {
      const it = items.get(id);
      if (!it || it.status !== "open") continue;
      settled.push(id);
      if (promised.length > 0) {
        close(it, "superseded", e.at, "rule", "the agent took it on as a promise", promised[0]);
        continue;
      }
      const moved = it.head && e.head && it.head !== e.head ? `; commits ${shortSha(it.head)}..${shortSha(e.head)}` : "";
      close(it, "done", e.at, "rule", `the agent replied at ${e.at.slice(0, 16)}${e.question ? ", ending on a question" : ""}${moved}`);
    }

    // "I'll report back": the next end of a turn in the session is the report, unless it promises again.
    const renewed = promised.find((id) => items.get(id)?.reportBack);
    for (const it of items.values()) {
      if (it.status !== "open" || !it.reportBack || it.session !== e.session || promised.includes(it.id)) continue;
      if (it.at >= e.at) continue;
      if (renewed) close(it, "superseded", e.at, "rule", "the agent renewed it at the next end of a turn", renewed);
      else close(it, "done", e.at, "rule", `the agent came back at ${e.at.slice(0, 16)}`);
    }

    for (const id of e.doneIds ?? []) {
      const it = items.get(id);
      if (it && isOpen(id) && !promised.includes(id)) {
        close(it, "done", e.at, "agent", `named as done in session ${e.session.slice(0, 8)} at ${e.at.slice(0, 16)}`);
      }
    }

    const refs = new Set((e.doneRefs ?? []).map((x) => x.toLowerCase()));
    if (refs.size > 0) {
      const here = e.repo || e.cwd ? { repo: e.repo, cwd: e.cwd } : (where.get(e.session) ?? {});
      for (const it of items.values()) {
        if (it.status !== "open" || it.kind === "ask" || promised.includes(it.id) || it.at >= e.at) continue;
        if (!sameRepo(it, here)) continue;
        const hit = it.refs.find((x) => refs.has(x.toLowerCase()));
        if (hit) close(it, "done", e.at, "agent", `reported ${hit} done in session ${e.session.slice(0, 8)} at ${e.at.slice(0, 16)}`);
      }
    }

    // "Wired the button to the writer" after "Next step: wire the button to the writer".
    if (e.doneTexts?.length) {
      const here = e.repo || e.cwd ? { repo: e.repo, cwd: e.cwd } : (where.get(e.session) ?? {});
      const reports = e.doneTexts.map((x) => ({ text: x, words: [...tokenize(x)] }));
      for (const it of items.values()) {
        if (it.status !== "open" || it.kind === "ask" || promised.includes(it.id) || it.at >= e.at) continue;
        if (!sameRepo(it, here)) continue;
        const hit = reports.find((rep) => sameWords(it.text, rep.words));
        if (hit) close(it, "done", e.at, "rule", `the agent reported: "${hit.text.slice(0, 100)}" at ${e.at.slice(0, 16)}`);
      }
    }

    r.pending = [];
    r.lastTurn = [...settled, ...promised];
  }

  return { items: [...items.values()], sessions };
}

function toItem(e: AddEvent): PromiseItem {
  const it: PromiseItem = {
    id: e.id,
    kind: e.kind,
    by: e.by,
    text: e.text,
    agent: e.agent,
    session: e.session,
    cwd: e.cwd,
    repo: e.repo,
    at: e.at,
    head: e.head,
    refs: e.refs ?? [],
    via: e.via,
    status: "open",
  };
  if (e.reportBack) it.reportBack = true;
  if (e.lasting) it.lasting = true;
  if (e.waitsOn) it.waitsOn = e.waitsOn;
  if (e.withheld) it.withheld = e.withheld;
  return it;
}
