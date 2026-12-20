/**
 * `sheal asks` with recorded promises (ADR 0007). In a session the hooks
 * saw, from the first event they recorded, an ask is a loose end only if a
 * promise that came from it is still open; otherwise it is not, whatever the
 * mining rules guessed. Open promises that no mined ask holds (added by hand,
 * from agents sheal cannot read, from before the window) are listed as loose
 * ends of their own. Sessions the hooks did not see keep the mining rules.
 */

import { basename } from "node:path";
import { isThirdPartyPromise } from "../asks/items.js";
import type { Ask, PromiseRef } from "../asks/loader.js";
import { clip } from "./detect.js";
import type { PromiseItem, PromiseState } from "./types.js";

/** Her prompt and the ask sheal mined from it are the same message, a moment apart. */
const SAME_PROMPT_MS = 120_000;

export interface ApplyOptions {
  /** Only orphans whose repo or folder contains this. */
  project?: string;
}

export interface ApplyResult {
  asks: Ask[];
  /** Open promises no mined ask holds, as loose ends. */
  orphans: Ask[];
}

function ref(it: PromiseItem): PromiseRef {
  const r: PromiseRef = { id: it.id, kind: it.kind, by: it.by, status: it.status, text: it.text, at: it.at };
  if (it.evidence) r.evidence = it.evidence;
  return r;
}

function normalize(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function day(iso: string): string {
  return iso.slice(0, 16).replace("T", " ");
}

function classOf(open: PromiseItem[]): Ask["class"] {
  return open.some((i) => isThirdPartyPromise(i.text)) ? "third-party-promise" : "commitment";
}

function reasonOf(open: PromiseItem[]): string {
  const first = open[0];
  const more = open.length > 1 ? ` (and ${open.length - 1} more)` : "";
  return `recorded promise ${first.id} is open since ${day(first.at)}: "${clip(first.text, 120)}"${more}`;
}

/** The mined ask each recorded promise came from. */
function link(asks: Ask[], state: PromiseState): Map<Ask, PromiseItem[]> {
  const bySession = new Map<string, Ask[]>();
  for (const a of asks) bySession.set(a.sessionId, [...(bySession.get(a.sessionId) ?? []), a]);
  for (const list of bySession.values()) list.sort((x, y) => x.timestamp.localeCompare(y.timestamp));

  const out = new Map<Ask, PromiseItem[]>();
  for (const it of state.items) {
    if (!it.session) continue;
    const list = bySession.get(it.session)?.filter((a) => a.asker === "me");
    if (!list?.length) continue;
    const t = Date.parse(it.at);
    let owner: Ask | undefined;
    if (it.by === "me") {
      let best = Infinity;
      for (const a of list) {
        const d = Math.abs(Date.parse(a.timestamp) - t);
        if (d <= SAME_PROMPT_MS && d < best) [best, owner] = [d, a];
      }
    } else {
      // The ask whose turn ended with this promise: the latest one before it.
      for (const a of list) if (Date.parse(a.timestamp) <= t + 5_000) owner = a;
    }
    if (owner) out.set(owner, [...(out.get(owner) ?? []), it]);
  }
  return out;
}

export function applyPromises(asks: Ask[], state: PromiseState, opts: ApplyOptions = {}): ApplyResult {
  const linked = link(asks, state);
  const used = new Set<string>();
  for (const items of linked.values()) for (const i of items) used.add(i.id);

  for (const a of asks) {
    const since = state.sessions.get(a.sessionId);
    if (!since || a.asker !== "me" || Date.parse(a.timestamp) < Date.parse(since) - SAME_PROMPT_MS) continue;
    const items = (linked.get(a) ?? []).sort((x, y) => x.at.localeCompare(y.at));
    a.recorded = true;
    if (items.length) a.promises = items.map(ref);
    const open = items.filter((i) => i.status === "open");
    if (open.length) {
      a.class = classOf(open);
      a.status = open.some((i) => i.waitsOn === "me") ? "waiting" : "open";
      a.reason = reasonOf(open);
      delete a.closure;
      a.looseEnd = !a.dismissed;
      continue;
    }
    if (a.looseEnd) {
      const how = items.length ? items.map((i) => `${i.id} ${i.status}${i.evidence ? ` (${clip(i.evidence, 80)})` : ""}`).join("; ") : "nothing from this ask is open";
      a.closure = { source: "promise", evidence: `recorded: ${how}` };
      a.reason = `closed by the record (promise): ${how}`;
      if (a.status !== "dropped") a.status = "done";
    }
    a.looseEnd = false;
  }

  const f = opts.project ? normalize(opts.project) : "";
  const orphans: Ask[] = state.items
    .filter((i) => i.status === "open" && !used.has(i.id))
    .filter((i) => !f || [i.repo, i.cwd].some((c) => !!c && normalize(c).includes(f)))
    .map((i) => ({
      id: i.id,
      timestamp: i.at,
      agent: i.agent,
      project: basename(i.repo ?? i.cwd ?? "") || "-",
      cwd: i.cwd ?? "",
      sessionId: i.session ?? "",
      asker: "me" as const,
      text: i.text,
      followUps: [],
      status: i.waitsOn === "me" ? ("waiting" as const) : ("open" as const),
      reason: reasonOf([i]),
      evidence: "",
      judgedBy: "heuristic" as const,
      class: classOf([i]),
      recorded: true,
      promises: [ref(i)],
      looseEnd: true,
    }));
  return { asks, orphans };
}
