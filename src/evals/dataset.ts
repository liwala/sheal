/**
 * Load an eval dataset: a directory with labels.jsonl (and optionally
 * manifest.json), or a single labels .jsonl file.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { loadLabels } from "./labels.js";
import type { DatasetManifest, Labels } from "./types.js";

export interface Dataset {
  /** The path given */
  path: string;
  /** Directory the dataset's relative paths resolve against */
  dir: string;
  manifest: DatasetManifest | null;
  labels: Labels;
  name: string;
  synthetic: boolean;
  /** Absolute fake home with .claude, .codex, ... (only when the manifest names one) */
  home?: string;
  entireRepo?: string;
  learningsDir?: string;
  project?: string;
  now: Date;
  window?: { since: Date; until: Date };
}

function abs(dir: string, p: string | undefined): string | undefined {
  if (!p) return undefined;
  return isAbsolute(p) ? p : join(dir, p);
}

export function loadDataset(path: string): Dataset {
  const full = resolve(path);
  if (!existsSync(full)) throw new Error(`dataset not found: ${path}`);
  const isFile = statSync(full).isFile();
  const dir = isFile ? dirname(full) : full;
  const labelsPath = isFile ? full : join(full, "labels.jsonl");
  if (!existsSync(labelsPath)) throw new Error(`no labels.jsonl in ${path}`);

  const manifestPath = join(dir, "manifest.json");
  const manifest =
    !isFile && existsSync(manifestPath) ? (JSON.parse(readFileSync(manifestPath, "utf-8")) as DatasetManifest) : null;
  if (manifest && manifest.format !== "sheal-eval-dataset/1") {
    throw new Error(`unsupported dataset format: ${String(manifest.format)}`);
  }

  const learnings = join(dir, "learnings");
  return {
    path: full,
    dir,
    manifest,
    labels: loadLabels(labelsPath),
    name: manifest?.name ?? (isFile ? labelsPath.split("/").pop()! : dir.split("/").pop()!),
    synthetic: manifest?.synthetic === true,
    home: abs(dir, manifest?.home),
    entireRepo: abs(dir, manifest?.entireRepo),
    learningsDir: existsSync(learnings) ? learnings : undefined,
    project: manifest?.project,
    now: manifest?.now ? new Date(manifest.now) : new Date(),
    window: manifest?.window
      ? { since: new Date(manifest.window.since), until: new Date(manifest.window.until) }
      : undefined,
  };
}
