/**
 * Markdown and JSON output for `sheal asks`. Every string from a session log
 * passes through redactSecrets on the way out.
 */

import { redactSecrets } from "./redact.js";
import { STATUS_ORDER } from "./status.js";
import type { Ask, AgentScan } from "./loader.js";
import type { AskStatus } from "./status.js";

export interface AsksReport {
  generatedAt: string;
  window: { since: string; until: string };
  /** Label used for the person's own asks. */
  me: string;
  project?: string;
  judged: boolean;
  scans: AgentScan[];
  asks: Ask[];
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function head(text: string, n: number): string {
  const t = oneLine(text);
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
}

function tail(text: string, n: number): string {
  const t = oneLine(text);
  return t.length > n ? `…${t.slice(-(n - 1))}` : t;
}

function squeeze(text: string, h: number, t: number): string {
  if (text.length <= h + t + 5) return text.trim();
  return `${text.slice(0, h).trim()} … ${text.slice(-t).trim()}`;
}

function askerLabel(ask: Ask, me: string): string {
  return ask.asker === "me" ? me : ask.asker;
}

function counts(asks: Ask[], me: string) {
  const byAsker: Record<string, number> = {};
  const byStatus: Record<AskStatus, number> = { waiting: 0, open: 0, dropped: 0, done: 0 };
  for (const a of asks) {
    const label = askerLabel(a, me);
    byAsker[label] = (byAsker[label] ?? 0) + 1;
    byStatus[a.status]++;
  }
  return { total: asks.length, byAsker, byStatus };
}

export function formatAsksJSON(report: AsksReport): string {
  const asks = report.asks.map(({ next: _next, ...a }) => ({
    ...a,
    asker: askerLabel(a, report.me),
    text: redactSecrets(squeeze(a.text, 1000, 0)),
    forwarded: a.forwarded ? redactSecrets(head(a.forwarded, 300)) : undefined,
    followUps: a.followUps.map((f) => redactSecrets(head(f, 200))),
    evidence: redactSecrets(squeeze(a.evidence, 150, 600)),
    reason: redactSecrets(a.reason),
    subagent: a.subagent
      ? { ...a.subagent, description: a.subagent.description ? redactSecrets(a.subagent.description) : undefined }
      : undefined,
  }));
  return JSON.stringify(
    {
      generatedAt: report.generatedAt,
      window: report.window,
      me: report.me,
      project: report.project,
      judged: report.judged,
      counts: counts(report.asks, report.me),
      scans: report.scans,
      asks,
    },
    null,
    2,
  );
}

const HEADINGS: Record<AskStatus, (me: string) => string> = {
  waiting: (me) => `Waiting on ${me}`,
  open: () => "Open",
  dropped: () => "Dropped",
  done: () => "Done",
};

const BLURBS: Record<AskStatus, (me: string) => string> = {
  waiting: () => "The agent ended on a question or an offer, and no answer followed.",
  open: () => "The session ended mid-work, or is still running.",
  dropped: () => "Cancelled, interrupted without a restart, or replaced by a change of course.",
  done: () => "A completion report followed.",
};

function fmtTime(iso: string): string {
  return iso.slice(0, 16).replace("T", " ");
}

export function formatAsksMarkdown(report: AsksReport): string {
  const { me } = report;
  const c = counts(report.asks, me);
  const lines: string[] = [];
  lines.push(`# Asks since ${report.window.since.slice(0, 10)}`);
  lines.push("");
  lines.push(
    `${c.total} asks from ${fmtTime(report.window.since)} to ${fmtTime(report.window.until)} UTC` +
      (report.project ? `, project matching "${report.project}"` : "") +
      `. Status by ${report.judged ? "Haiku, with heuristics as fallback" : "heuristics"}.`,
  );
  lines.push("");
  lines.push(`- By asker: ${Object.entries(c.byAsker).map(([k, v]) => `${k} ${v}`).join(", ") || "none"}`);
  lines.push(`- By status: ${STATUS_ORDER.map((s) => `${HEADINGS[s](me).toLowerCase()} ${c.byStatus[s]}`).join(", ")}`);
  const missing = report.scans.filter((s) => !s.available);
  if (missing.length > 0) {
    lines.push(`- Not scanned: ${missing.map((s) => `${s.agent} (${s.error ?? "unavailable"})`).join(", ")}`);
  }

  for (const status of STATUS_ORDER) {
    const group = report.asks.filter((a) => a.status === status).sort((a, b) => b.timestamp.localeCompare(a.timestamp));
    if (group.length === 0) continue;
    lines.push("");
    lines.push(`## ${HEADINGS[status](me)} (${group.length})`);
    lines.push("");
    lines.push(BLURBS[status](me));
    for (const a of group) {
      lines.push("");
      const who =
        a.asker === "agent"
          ? `agent${a.subagent?.description ? ` (${redactSecrets(head(a.subagent.description, 60))})` : ""}`
          : askerLabel(a, me);
      const session = a.parentSessionId ? `\`${a.parentSessionId.slice(0, 8)}\` subagent` : `\`${a.sessionId.slice(0, 8)}\``;
      lines.push(`- **${fmtTime(a.timestamp)}** · ${who} · ${a.agent} · ${a.project} · ${session}`);
      lines.push(`  - Ask: ${redactSecrets(head(a.text, 240))}`);
      if (a.forwarded) lines.push(`  - Forwarded with it: ${redactSecrets(head(a.forwarded, 100))}`);
      if (a.followUps.length > 0) {
        lines.push(`  - Then: ${a.followUps.slice(-3).map((f) => `"${redactSecrets(head(f, 60))}"`).join(", ")}`);
      }
      lines.push(`  - Last reply: ${a.evidence ? redactSecrets(tail(a.evidence, 240)) : "(none)"}`);
      lines.push(`  - Why ${status}: ${redactSecrets(a.reason)}${a.judgedBy === "haiku" ? " (Haiku)" : ""}`);
    }
  }
  lines.push("");
  return lines.join("\n");
}
