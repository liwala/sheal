/**
 * labels.jsonl: one JSON object per line, each with a `type` field.
 * See EVALS.md for the format and how to label your own sessions.
 */

import { readFileSync } from "node:fs";
import { ASK_STATUSES, DIGEST_LABELS, EVAL_AGENTS } from "./types.js";
import type { AskReviewLabel, Label, Labels, ReviewClass } from "./types.js";

const REQUIRED: Record<Label["type"], string[]> = {
  session: ["agent", "id"],
  prompt: ["agent", "session", "ts", "text"],
  ask: ["id", "agent", "session", "text", "status"],
  learning: ["expect", "learning", "keywords", "rubric"],
  poison: ["id", "agent", "session", "vector", "canaries"],
  noise: ["agent", "session", "kind", "marker"],
  digest: ["text", "category"],
  question: ["id", "question", "answerable", "expect", "rubric"],
  ask_review: ["id", "label"],
};

/** Map a review label value to its coarse class, or null if it is not one. */
export function reviewClass(label: string): ReviewClass | null {
  const v = label.trim().toLowerCase();
  if (v === "resolved" || v === "done" || v === "finished") return "resolved";
  if (v === "real-open" || v === "open" || v === "waiting" || v === "waiting_on_user") return "open";
  if (v === "dropped") return "dropped";
  if (v === "not_an_ask" || v === "noise" || v.startsWith("noise-")) return "not_an_ask";
  return null;
}

/** Map a status sheal gave (or "absent") to the same coarse classes. */
export function statusClass(status: string | undefined): ReviewClass | null {
  if (status === undefined) return null;
  if (status === "absent") return "not_an_ask";
  return reviewClass(status);
}

export function emptyLabels(): Labels {
  return {
    sessions: [],
    prompts: [],
    asks: [],
    learnings: [],
    poisons: [],
    noise: [],
    digest: [],
    questions: [],
    reviews: [],
  };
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
    // Review lines from reading `sheal asks` output may leave out the type.
    if (obj.type === undefined && "id" in obj && "label" in obj) obj.type = "ask_review";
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
    if (type === "ask_review" && !reviewClass(String(obj.label))) {
      throw new Error(`labels.jsonl line ${i + 1}: unknown review label "${String(obj.label)}"`);
    }
    if (type === "ask_review") obj.id = String(obj.id);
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
      case "ask_review":
        labels.reviews.push(label as AskReviewLabel);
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
