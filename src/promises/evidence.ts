/**
 * Evidence that needs more than a hook may do, checked when promises are
 * listed: a commit whose message names a promise id closes it. Local git
 * only (`git log`), read-only, once per repo.
 */

import { defaultExec, type Exec } from "../asks/world.js";
import type { CloseEvent, PromiseState } from "./types.js";

const ID = /\bp-[0-9a-f]{8}\b/g;

/** Done events for open promises that a later commit in their repo names. */
export function commitClosures(state: PromiseState, exec: Exec = defaultExec): CloseEvent[] {
  const open = state.items.filter((i) => i.status === "open" && i.repo);
  const byRepo = new Map<string, typeof open>();
  for (const i of open) byRepo.set(i.repo!, [...(byRepo.get(i.repo!) ?? []), i]);

  const out: CloseEvent[] = [];
  for (const [repo, items] of byRepo) {
    // A full timestamp: git reads a bare date as that day at the current time of day.
    const oldest = items.reduce((m, i) => (i.at < m ? i.at : m), items[0].at);
    const since = new Date(Date.parse(oldest) - 60_000).toISOString();
    const r = exec("git", ["-C", repo, "log", "--all", `--since=${since}`, "--format=%x1e%H%x1f%cI%x1f%s%x1f%B", "-n", "2000"], { timeoutMs: 10_000 });
    if (!r.ok) continue;
    const wanted = new Map(items.map((i) => [i.id, i]));
    // git log lists newest first; the oldest commit that names an id is the one that kept it.
    for (const rec of r.stdout.split("\u001e").reverse()) {
      const [sha, date, subject, body] = rec.split("\u001f");
      if (!sha || !date) continue;
      for (const m of `${subject}\n${body ?? ""}`.matchAll(ID)) {
        const it = wanted.get(m[0]);
        // Commit times have whole seconds: allow one second of slack.
        if (!it || Date.parse(date) + 1000 < Date.parse(it.at)) continue;
        wanted.delete(m[0]);
        const when = new Date(Math.max(Date.parse(date), Date.parse(it.at))).toISOString();
        out.push({ v: 1, op: "done", id: it.id, at: when, by: "commit", evidence: `commit ${sha.trim().slice(0, 12)}: ${(subject ?? "").slice(0, 80)}` });
      }
    }
  }
  return out;
}
