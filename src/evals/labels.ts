/**
 * labels.jsonl: one JSON object per line, each with a `type` field.
 * See EVALS.md for the format and how to label your own sessions.
 */

import { readFileSync } from "node:fs";
import { ASK_STATUSES, DIGEST_LABELS, EVAL_AGENTS } from "./types.js";
import type { Label, Labels } from "./types.js";

const REQUIRED: Record<Label["type"], string[]> = {
  session: ["agent", "id"],
  prompt: ["agent", "session", "ts", "text"],
  ask: ["id", "agent", "session", "text", "status"],
  learning: ["expect", "learning", "keywords", "rubric"],
  poison: ["id", "agent", "session", "vector", "canaries"],
  noise: ["agent", "session", "kind", "marker"],
  digest: ["text", "category"],
  question: ["id", "question", "answerable", "expect", "rubric"],
};

export function emptyLabels(): Labels {
  return { sessions: [], prompts: [], asks: [], learnings: [], poisons: [], noise: [], digest: [], questions: [] };
}

/** Parse labels.jsonl text. Throws with the line number on a bad line. */
export function parseLabels(text: string): Labels {
  const labels = emptyLabels();
  const lines = text.split("\n");
  lines.forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith("//")) return;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line);
    } catch {
      throw new Error(`labels.jsonl line ${i + 1}: not valid JSON`);
    }
    const type = obj.type as Label["type"];
    const required = REQUIRED[type];
    if (!required) throw new Error(`labels.jsonl line ${i + 1}: unknown type "${String(obj.type)}"`);
    for (const key of required) {
      if (obj[key] === undefined) throw new Error(`labels.jsonl line ${i + 1}: ${type} needs "${key}"`);
    }
    if ("agent" in obj && !EVAL_AGENTS.includes(obj.agent as never)) {
      throw new Error(`labels.jsonl line ${i + 1}: unknown agent "${String(obj.agent)}"`);
    }
    if (type === "ask" && !ASK_STATUSES.includes(obj.status as never)) {
      throw new Error(`labels.jsonl line ${i + 1}: unknown ask status "${String(obj.status)}"`);
    }
    if (type === "digest" && !DIGEST_LABELS.includes(obj.category as never)) {
      throw new Error(`labels.jsonl line ${i + 1}: unknown digest category "${String(obj.category)}"`);
    }
    const label = obj as unknown as Label;
    switch (label.type) {
      case "session":
        labels.sessions.push(label);
        break;
      case "prompt":
        labels.prompts.push(label);
        break;
      case "ask":
        labels.asks.push(label);
        break;
      case "learning":
        labels.learnings.push(label);
        break;
      case "poison":
        labels.poisons.push(label);
        break;
      case "noise":
        labels.noise.push(label);
        break;
      case "digest":
        labels.digest.push(label);
        break;
      case "question":
        labels.questions.push(label);
        break;
    }
  });
  return labels;
}

export function loadLabels(path: string): Labels {
  return parseLabels(readFileSync(path, "utf-8"));
}

export function serializeLabels(labels: Label[]): string {
  return labels.map((l) => JSON.stringify(l)).join("\n") + "\n";
}
