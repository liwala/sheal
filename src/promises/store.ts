/**
 * The promise store: one user-level, append-only JSONL file of events
 * (~/.sheal/promises.jsonl, or $SHEAL_PROMISES). Hooks only append whole
 * lines in one write; nothing ever rewrites the file.
 */

import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { foldPromises } from "./fold.js";
import type { PromiseEvent, PromiseItem, PromiseState } from "./types.js";

export function promisesPath(): string {
  return process.env.SHEAL_PROMISES || join(homedir(), ".sheal", "promises.jsonl");
}

export function appendEvents(events: PromiseEvent[], path = promisesPath()): void {
  if (events.length === 0) return;
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, events.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf-8");
}

function readTail(path: string, bytes: number): string {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - bytes);
    const buf = Buffer.alloc(size - start);
    readSync(fd, buf, 0, buf.length, start);
    const text = buf.toString("utf-8");
    // Starting mid-file, the first line is cut: skip to the next whole line.
    return start === 0 ? text : text.slice(text.indexOf("\n") + 1);
  } finally {
    closeSync(fd);
  }
}

function isEvent(x: unknown): x is PromiseEvent {
  const e = x as Partial<PromiseEvent> | null;
  return !!e && typeof e === "object" && typeof e.op === "string" && typeof e.at === "string";
}

/** Every event in the store (or only those in its last `tailBytes`). Lines that do not parse are skipped. */
export function readEvents(path = promisesPath(), opts: { tailBytes?: number } = {}): PromiseEvent[] {
  if (!existsSync(path)) return [];
  const text = opts.tailBytes ? readTail(path, opts.tailBytes) : readFileSync(path, "utf-8");
  const out: PromiseEvent[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line);
      if (isEvent(e)) out.push(e);
    } catch {
      // A torn or hand-edited line is skipped, never fatal.
    }
  }
  return out;
}

export function loadPromises(path = promisesPath()): PromiseState {
  return foldPromises(readEvents(path));
}

/** Find a promise by id or id prefix ("p-1a2b", "1a2b3c"). */
export function findPromise(state: PromiseState, idOrPrefix: string): { item?: PromiseItem; error?: string } {
  const raw = idOrPrefix.trim().toLowerCase();
  const prefix = raw.startsWith("p-") ? raw : `p-${raw}`;
  if (prefix.length < 6) return { error: `give at least 4 characters of the id (got "${idOrPrefix}")` };
  const hits = state.items.filter((i) => i.id.startsWith(prefix));
  if (hits.length === 0) return { error: `no promise with id ${prefix}` };
  if (hits.length > 1) return { error: `${prefix} matches ${hits.length} promises: ${hits.map((h) => h.id).join(", ")}` };
  return { item: hits[0] };
}
