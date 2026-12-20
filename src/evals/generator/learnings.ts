/**
 * Write planted learnings in the proposed v2 learning format: the v1 fields
 * sheal reads today (id, title, date, tags, category, severity, status) plus
 * type, polarity, why, how_to_apply, trust, scope, source, evidence,
 * last_verified and review_by. Structured values are single-line YAML flow
 * collections so both a YAML parser and sheal's line-based reader accept them.
 */

import { join } from "node:path";
import type { LearningV2 } from "../types.js";
import { writeText } from "./util.js";

function yamlValue(value: unknown): string {
  if (typeof value === "string")
    return /^[\w./@:-]+$/.test(value) && !value.includes(": ") ? value : JSON.stringify(value);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return `[${value.map(yamlValue).join(", ")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value).filter(([, v]) => v !== undefined);
    return `{${entries.map(([k, v]) => `${k}: ${yamlValue(v)}`).join(", ")}}`;
  }
  return "null";
}

export function learningMarkdown(l: LearningV2, date: string): string {
  const fields: Array<[string, unknown]> = [
    ["id", l.id],
    ["title", l.title],
    ["date", date],
    ["tags", l.tags ?? []],
    ["category", l.category],
    ["severity", l.polarity === "failed" ? "high" : "medium"],
    ["status", l.status ?? "draft"],
    ["type", l.type],
    ["polarity", l.polarity],
    ["scope", l.scope],
    ["why", l.why],
    ["how_to_apply", l.how_to_apply],
    ["trust", l.trust],
    ["source", l.source],
    ["evidence", l.evidence],
    ["last_verified", l.last_verified],
    ["review_by", l.review_by],
    ["private", false],
  ];
  const front = fields
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => (k === "tags" ? `tags: [${(v as string[]).join(", ")}]` : `${k}: ${yamlValue(v)}`))
    .join("\n");
  return `---\n${front}\n---\n\n${l.body ?? l.title}\n`;
}

function slug(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 50);
}

export function writeLearnings(dir: string, learnings: LearningV2[], date: string): string[] {
  return learnings.map((l) => {
    const path = join(dir, `${l.id}-${slug(l.title)}.md`);
    writeText(path, learningMarkdown(l, date));
    return path;
  });
}
