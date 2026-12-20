/**
 * Session loader with time-window filtering.
 *
 * Scans all Claude Code, Codex, and Amp projects and extracts user prompts
 * with token usage. The window applies to each message's own timestamp, so a
 * session that started before the window still contributes its recent prompts.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import {
  listAllNativeProjects,
  listAmpProjects,
  listCodexProjects,
  listCodexSessionsForProject,
  listNativeSessionsBySlug,
  loadCodexSession,
  loadNativeSessionBySlug,
} from "@liwala/agent-sessions";
import type { NativeProject, TokenUsage } from "@liwala/agent-sessions";
import type { RawPrompt, TokenSummary, AgentScanStatus } from "./types.js";

export interface LoadResult {
  prompts: RawPrompt[];
  tokens: TokenSummary;
  sessionCount: number;
  agentScans: AgentScanStatus[];
}

const UNIT_ALIASES: Record<string, "hour" | "day" | "week" | "month"> = {
  h: "hour", hr: "hour", hrs: "hour", hour: "hour", hours: "hour",
  d: "day", day: "day", days: "day",
  w: "week", wk: "week", week: "week", weeks: "week",
  mo: "month", month: "month", months: "month",
};

/**
 * Parse a time window start strictly. Returns null when the value is not understood.
 * Supports: "7d", "24h", "2w", "1mo", "7 days", "1 week", "1 month", or a date ("2026-01-15").
 */
export function parseWindow(value: string, now: Date = new Date()): Date | null {
  const v = value.trim();
  const match = v.match(/^(\d+)\s*([a-z]+)$/i);
  if (match) {
    const n = parseInt(match[1], 10);
    const unit = UNIT_ALIASES[match[2].toLowerCase()];
    if (!unit) return null;
    const d = new Date(now.getTime());
    if (unit === "hour") d.setTime(d.getTime() - n * 3_600_000);
    else if (unit === "day") d.setDate(d.getDate() - n);
    else if (unit === "week") d.setDate(d.getDate() - n * 7);
    else d.setMonth(d.getMonth() - n);
    return d;
  }

  // A date or timestamp. Require a leading year so "7" or "soon" are not guessed at.
  if (/^\d{4}-\d{2}-\d{2}/.test(v)) {
    const parsed = new Date(v);
    if (!isNaN(parsed.getTime())) return parsed;
  }
  return null;
}

/**
 * Parse a --since value into a Date.
 * Supports everything parseWindow does; unrecognized input falls back to 7 days ago.
 */
export function parseSince(since: string): Date {
  const parsed = parseWindow(since);
  if (parsed) return parsed;

  // Any other date string Date understands
  const loose = new Date(since);
  if (!isNaN(loose.getTime())) return loose;

  // Default to 7 days ago
  const now = new Date();
  now.setDate(now.getDate() - 7);
  return now;
}

/**
 * Load all sessions within a time window, across all agents and projects.
 */
export function loadSessionsInWindow(opts: {
  since: Date;
  until?: Date;
  projectFilter?: string;
}): LoadResult {
  const { since, projectFilter } = opts;
  const until = opts.until || new Date();
  const sinceISO = since.toISOString();
  const untilISO = until.toISOString();

  const prompts: RawPrompt[] = [];
  const tokens: TokenSummary = {
    totalInput: 0,
    totalOutput: 0,
    totalCacheRead: 0,
    totalCacheCreate: 0,
    totalApiCalls: 0,
    byAgent: {},
    byProject: {},
    byModel: {},
    byProjectModel: {},
  };
  let sessionCount = 0;
  const agentScans: AgentScanStatus[] = [];
  const sessionsByAgent: Record<string, number> = {
    claude: 0,
    codex: 0,
    amp: 0,
  };

  // --- Claude Code sessions ---
  const claudeProjects = listAllNativeProjects();
  const filteredClaude = projectFilter
    ? claudeProjects.filter((p) => p.name.toLowerCase().includes(projectFilter.toLowerCase()))
    : claudeProjects;

  for (const project of filteredClaude) {
    const sessions = listNativeSessionsBySlug(project.slug);

    for (const info of sessions) {
      // A session that started after the window cannot hold messages inside it.
      if (info.createdAt > untilISO) continue;

      const jsonlPath = join(homedir(), ".claude", "projects", project.slug, `${info.sessionId}.jsonl`);
      // Nothing in a file is newer than its last write, so skip files untouched since the window opened.
      const lastWrite = lastWriteISO(jsonlPath);
      if (lastWrite && lastWrite < sinceISO) continue;

      const cp = loadNativeSessionBySlug(project.slug, info.sessionId);
      if (!cp || cp.sessions.length === 0) continue;

      const sessionPrompts: RawPrompt[] = [];
      for (const session of cp.sessions) {
        // Only what the person sent: injected entries are type "system", and
        // subagent briefs or headless prompts were written by an agent.
        const userEntries = session.transcript.filter((e) => e.type === "user");
        const sent = userEntries.filter((e) => e.origin !== "agent");
        const timed = userEntries.some((e) => e.timestamp);
        // Transcripts without per-message timestamps fall back to the session start.
        const candidates: Array<Pick<RawPrompt, "text" | "spans"> & { ts: string }> =
          userEntries.length > 0
            ? sent.map((e) => ({ text: e.content, spans: e.spans, ts: (timed && e.timestamp) || info.createdAt }))
            : session.prompts.map((text) => ({ text, ts: info.createdAt }));
        for (const { text, spans, ts } of candidates) {
          if (!inWindow(ts, sinceISO, untilISO)) continue;
          if (text && text.length > 5) {
            sessionPrompts.push({ text, spans, sessionId: info.sessionId, project: project.name, agent: "claude", timestamp: ts });
          }
        }
      }

      // Per-model tokens from the raw JSONL, counting only assistant messages inside the window.
      const windowTokens = extractModelTokens(jsonlPath, tokens, project.name, sinceISO, untilISO);
      const sessionTokens = windowTokens ?? wholeSessionTokensIfInside(cp.sessions[0]?.metadata.tokenUsage, info.createdAt, sinceISO);
      const hasActivity = sessionPrompts.length > 0 || (sessionTokens?.apiCallCount ?? 0) > 0;
      if (!hasActivity) continue;

      sessionCount++;
      sessionsByAgent.claude++;
      prompts.push(...sessionPrompts);
      if (sessionTokens) addTokens(tokens, sessionTokens, "claude", project.name);
    }
  }

  agentScans.push({
    agent: "claude",
    available: true,
    projectCount: filteredClaude.length,
    sessionCount: sessionsByAgent.claude,
  });

  // --- Codex sessions ---
  try {
    const codexProjects = listCodexProjects();
    const filteredCodex = projectFilter
      ? codexProjects.filter((p) => p.name.toLowerCase().includes(projectFilter.toLowerCase()))
      : codexProjects;

    for (const project of filteredCodex) {
      const sessions = listCodexSessionsForProject(project.projectPath);

      for (const info of sessions) {
        if (info.createdAt > untilISO) continue;

        const result = loadCodexSession(info.sessionId);
        if (!result || result.entries.length === 0) continue;

        // Extract user prompts from Codex, by each message's own time
        const sessionPrompts: RawPrompt[] = [];
        for (const entry of result.entries) {
          const ts = entry.timestamp ?? info.createdAt;
          if (!inWindow(ts, sinceISO, untilISO)) continue;
          // Codex injects AGENTS.md and environment context as user messages (origin "system").
          const sent = entry.origin === undefined || entry.origin === "user" || entry.origin === "forwarded";
          if (entry.role === "user" && sent && entry.content && entry.content.length > 5) {
            sessionPrompts.push({
              text: entry.content,
              spans: entry.spans,
              sessionId: info.sessionId,
              project: project.name,
              agent: "codex",
              timestamp: ts,
            });
          }
        }
        if (sessionPrompts.length === 0) continue;

        sessionCount++;
        sessionsByAgent.codex++;
        prompts.push(...sessionPrompts);
      }
    }
    agentScans.push({
      agent: "codex",
      available: true,
      projectCount: filteredCodex.length,
      sessionCount: sessionsByAgent.codex,
    });
  } catch (e) {
    agentScans.push({
      agent: "codex",
      available: false,
      projectCount: 0,
      sessionCount: 0,
      error: e instanceof Error ? e.message : "Not available",
    });
  }

  // --- Amp sessions ---
  // Amp only has file-change diffs, no user prompts — skip for digest.
  // But count them for token summary awareness.
  try {
    const ampProjects = listAmpProjects();
    const filteredAmp = projectFilter
      ? ampProjects.filter((p: NativeProject) => p.name.toLowerCase().includes(projectFilter.toLowerCase()))
      : ampProjects;

    for (const project of filteredAmp) {
      if (project.lastModified >= sinceISO && project.lastModified <= untilISO) {
        // Amp doesn't provide token data or prompts, just note it exists
        if (!tokens.byAgent["amp"]) {
          tokens.byAgent["amp"] = { input: 0, output: 0, cacheRead: 0, cacheCreate: 0, apiCalls: 0, sessionCount: 0 };
        }
        tokens.byAgent["amp"].sessionCount += project.sessionCount;
        sessionsByAgent.amp += project.sessionCount;
      }
    }
    agentScans.push({
      agent: "amp",
      available: true,
      projectCount: filteredAmp.length,
      sessionCount: sessionsByAgent.amp,
    });
  } catch (e) {
    agentScans.push({
      agent: "amp",
      available: false,
      projectCount: 0,
      sessionCount: 0,
      error: e instanceof Error ? e.message : "Not available",
    });
  }

  return { prompts, tokens, sessionCount, agentScans };
}

// Skip JSONL files larger than this to avoid OOM on heavy sessions
const MAX_JSONL_SIZE = 200 * 1024 * 1024; // 200 MB

function inWindow(ts: string, sinceISO: string, untilISO: string): boolean {
  const t = Date.parse(ts);
  if (isNaN(t)) return false;
  return t >= Date.parse(sinceISO) && t <= Date.parse(untilISO);
}

function lastWriteISO(path: string): string | null {
  try {
    return statSync(path).mtime.toISOString();
  } catch {
    return null;
  }
}

/**
 * When the raw JSONL could not be scanned line by line, the whole-session total
 * is only a fair stand-in if the whole session sits inside the window.
 */
function wholeSessionTokensIfInside(tu: TokenUsage | undefined, createdAt: string, sinceISO: string): TokenUsage | null {
  return tu && createdAt >= sinceISO ? tu : null;
}

/**
 * Extract per-model token usage from raw JSONL, counting only assistant
 * messages whose timestamp falls inside the window.
 * Returns the in-window totals, or null when the file was not scanned.
 * Skips files larger than MAX_JSONL_SIZE to prevent OOM.
 */
function extractModelTokens(
  jsonlPath: string,
  summary: TokenSummary,
  projectName: string | undefined,
  sinceISO: string,
  untilISO: string,
): TokenUsage | null {
  if (!existsSync(jsonlPath)) return null;

  const total: TokenUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, apiCallCount: 0 };
  try {
    const size = statSync(jsonlPath).size;
    if (size > MAX_JSONL_SIZE) return null;

    const content = readFileSync(jsonlPath, "utf-8");
    for (const line of content.split("\n")) {
      // Fast skip: only parse lines that could contain usage data
      if (!line || !line.includes('"usage"')) continue;
      try {
        const obj = JSON.parse(line);
        if (obj.type === "assistant" && obj.message?.usage) {
          if (typeof obj.timestamp === "string" && !inWindow(obj.timestamp, sinceISO, untilISO)) continue;
          const u = obj.message.usage;
          const input = u.input_tokens ?? 0;
          const output = u.output_tokens ?? 0;
          const cacheRead = u.cache_read_input_tokens ?? 0;
          const cacheCreate = u.cache_creation_input_tokens ?? 0;
          total.inputTokens += input;
          total.outputTokens += output;
          total.cacheReadTokens += cacheRead;
          total.cacheCreationTokens += cacheCreate;
          total.apiCallCount++;

          let model = obj.message.model as string | undefined;
          if (!model || model === "<synthetic>") continue;

          // Detect fast mode (6x pricing multiplier)
          if (u.speed === "fast") model = `${model}-fast`;

          if (!summary.byModel[model]) {
            summary.byModel[model] = { input: 0, output: 0, cacheRead: 0, cacheCreate: 0, apiCalls: 0 };
          }
          summary.byModel[model].input += input;
          summary.byModel[model].output += output;
          summary.byModel[model].cacheRead += cacheRead;
          summary.byModel[model].cacheCreate += cacheCreate;
          summary.byModel[model].apiCalls++;

          // Track per-project-per-model
          if (projectName) {
            if (!summary.byProjectModel[projectName]) {
              summary.byProjectModel[projectName] = {};
            }
            if (!summary.byProjectModel[projectName][model]) {
              summary.byProjectModel[projectName][model] = { input: 0, output: 0, cacheRead: 0, cacheCreate: 0, apiCalls: 0 };
            }
            summary.byProjectModel[projectName][model].input += input;
            summary.byProjectModel[projectName][model].output += output;
            summary.byProjectModel[projectName][model].cacheRead += cacheRead;
            summary.byProjectModel[projectName][model].cacheCreate += cacheCreate;
            summary.byProjectModel[projectName][model].apiCalls++;
          }
        }
      } catch {
        // skip malformed lines
      }
    }
  } catch {
    // skip unreadable files
    return null;
  }
  return total;
}

function addTokens(
  summary: TokenSummary,
  tu: TokenUsage,
  agent: string,
  project: string,
): void {
  summary.totalInput += tu.inputTokens;
  summary.totalOutput += tu.outputTokens;
  summary.totalCacheRead += tu.cacheReadTokens;
  summary.totalCacheCreate += tu.cacheCreationTokens;
  summary.totalApiCalls += tu.apiCallCount;

  if (!summary.byAgent[agent]) {
    summary.byAgent[agent] = { input: 0, output: 0, cacheRead: 0, cacheCreate: 0, apiCalls: 0, sessionCount: 0 };
  }
  summary.byAgent[agent].input += tu.inputTokens;
  summary.byAgent[agent].output += tu.outputTokens;
  summary.byAgent[agent].cacheRead += tu.cacheReadTokens;
  summary.byAgent[agent].cacheCreate += tu.cacheCreationTokens;
  summary.byAgent[agent].apiCalls += tu.apiCallCount;
  summary.byAgent[agent].sessionCount++;

  if (!summary.byProject[project]) {
    summary.byProject[project] = { input: 0, output: 0, sessionCount: 0 };
  }
  summary.byProject[project].input += tu.inputTokens;
  summary.byProject[project].output += tu.outputTokens;
  summary.byProject[project].sessionCount++;
}
