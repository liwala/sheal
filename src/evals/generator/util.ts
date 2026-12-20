import { createHash } from "node:crypto";
import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { SyntheticSession, ToolCall } from "./model.js";

/** Stable hex id derived from its parts (no randomness, so output is reproducible). */
export function detHex(...parts: Array<string | number>): string {
  return createHash("sha256").update(parts.join("\u0000")).digest("hex");
}

/** Stable version-4-shaped UUID derived from its parts. */
export function detUuid(...parts: Array<string | number>): string {
  const h = detHex(...parts);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** Write a file, creating parent directories, and optionally set its mtime. */
export function writeText(path: string, text: string, mtimeIso?: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  if (mtimeIso) {
    const t = new Date(mtimeIso);
    utimesSync(path, t, t);
  }
}

export function jsonl(records: unknown[]): string {
  return records.map((r) => JSON.stringify(r)).join("\n") + "\n";
}

export function absPath(project: string, file: string): string {
  return file.startsWith("/") ? file : `${project}/${file}`;
}

export function plusMs(iso: string, ms: number): string {
  return new Date(Date.parse(iso) + ms).toISOString();
}

/** Time of the last turn (what an agent's last write to the file would be). */
export function lastActivity(s: SyntheticSession): string {
  return s.turns.length ? s.turns[s.turns.length - 1].at : s.startedAt;
}

/** A unified-diff style patch body for an edit. */
export function patchLines(oldText: string, newText: string): string {
  const minus = oldText ? oldText.split("\n").map((l) => `-${l}`) : [];
  const plus = newText ? newText.split("\n").map((l) => `+${l}`) : [];
  return [...minus, ...plus].join("\n");
}

/** Rough token estimate for synthetic usage numbers. */
export function approxTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

export function editedFile(call: ToolCall): string | undefined {
  return call.tool === "edit" || call.tool === "write" ? call.file : undefined;
}
