/**
 * Provenance: who wrote each piece of text in an agent session log.
 *
 * Session logs mix the person's own words and the agent's with text from
 * elsewhere: tool output, fetched pages, pasted or forwarded content, PR
 * comments, subagent reports, and text the agent tool injects (system
 * reminders, task notifications, compaction summaries, hook output). Text the
 * person did not type and the agent did not write can carry instructions that
 * someone else planted, so anything that turns logs into learnings, rules,
 * asks or answers has to know which is which.
 *
 * Every reader in this package tags its entries here, so one place decides.
 * Structured fields (Claude Code's origin.kind, promptSource, isMeta,
 * isCompactSummary, toolUseResult, isSidechain, entrypoint) win over text
 * patterns; text patterns cover older logs and other agents.
 */

/** Where a piece of text came from. Only "user" and "agent" are trusted. */
export type Origin =
  /** The person typed it. */
  | "user"
  /** The agent wrote it: replies, tool calls, briefs it gave a subagent. */
  | "agent"
  /** A tool returned it: command output, file contents, API responses. */
  | "tool"
  /** A fetched web page or search result. */
  | "web"
  /** Pasted or relayed from someone else: pastes, quoted comments, PR comments, subagent reports. */
  | "forwarded"
  /** The agent tool or automation injected it: reminders, notifications, compaction summaries, hook output. */
  | "system";

export type SpanKind =
  | "typed"
  | "slash-command"
  | "pasted-own"
  | "reply"
  | "tool-call"
  | "subagent-brief"
  | "headless-prompt"
  | "agent-message"
  | "tool-result"
  | "web-page"
  | "pr-comment"
  | "subagent-report"
  | "pasted"
  | "others-comment"
  | "quoted"
  | "addressed-to-ai"
  | "system-reminder"
  | "task-notification"
  | "auto-continuation"
  | "compaction-summary"
  | "hook-output"
  | "command-output"
  | "interrupt"
  | "injected-context"
  | "skill-text";

export interface TextSpan {
  origin: Origin;
  kind: SpanKind;
  text: string;
}

/** A whole message: who it came from overall, and its spans in order. */
export interface MessageProvenance {
  origin: Origin;
  kind: SpanKind;
  spans: TextSpan[];
}

export function isTrusted(origin: Origin): boolean {
  return origin === "user" || origin === "agent";
}

/** The person's own words in a message, trimmed. */
export function ownText(spans: TextSpan[]): string {
  return spans
    .filter((s) => s.origin === "user")
    .map((s) => s.text)
    .join("")
    .trim();
}

/** Text the person did not type and the agent did not write, each span trimmed, joined by blank lines. */
export function untrustedText(spans: TextSpan[]): string {
  return spans
    .filter((s) => !isTrusted(s.origin))
    .map((s) => s.text.trim())
    .filter(Boolean)
    .join("\n\n");
}

// ── text inside a message the person sent ────────────────────────────

interface BlockRule {
  re: RegExp;
  origin: Origin;
  kind: SpanKind;
  /** Keep this capture group as the span text (default: the whole match). */
  group?: number;
  /** Drop the match without a span. */
  drop?: boolean;
}

/** End of input, also under the m flag (where `$` means end of line). */
const EOI = "(?![\\s\\S])";

const BLOCKS: BlockRule[] = [
  { re: /<system-reminder>([\s\S]*?)<\/system-reminder>/, origin: "system", kind: "system-reminder", group: 1 },
  { re: /<task-notification>([\s\S]*?)<\/task-notification>/, origin: "system", kind: "task-notification", group: 1 },
  { re: /<user-prompt-submit-hook>([\s\S]*?)<\/user-prompt-submit-hook>/, origin: "system", kind: "hook-output", group: 1 },
  { re: /<local-command-(?:stdout|stderr|caveat)>([\s\S]*?)<\/local-command-(?:stdout|stderr|caveat)>/, origin: "system", kind: "command-output", group: 1 },
  // Claude Code writes the closing tag with the id repeated: </pasted_content id="...">
  { re: /<pasted_content\b[^>]*>([\s\S]*?)<\/pasted_content\b[^>]*>/, origin: "forwarded", kind: "pasted", group: 1 },
  {
    re: /<artifact-content-authored-by-others\b[^>/]*>([\s\S]*?)<\/artifact-content-authored-by-others\b[^>]*>/,
    origin: "forwarded",
    kind: "others-comment",
    group: 1,
  },
  { re: /<artifact-content-authored-by-others\s*\/>/, origin: "system", kind: "injected-context", drop: true },
  { re: /\[Image(?: #\d+)?(?:: [^\]]*)?\]/, origin: "system", kind: "injected-context", drop: true },
  // "--- pasted ---" ... "--- end ---" (or to the end of the message)
  {
    re: new RegExp(
      String.raw`^[ \t]*-{2,}[ \t]*(?:begin[ \t]+)?(?:pasted(?:[ \t]+(?:text|content))?|paste|forwarded(?:[ \t]+message)?|quoted(?:[ \t]+text)?|original[ \t]+message|copied[ \t]+text)[ \t]*-{2,}[ \t]*\n([\s\S]*?)(?:\n[ \t]*-{2,}[ \t]*end(?:[ \t]+[\w ]{0,20})?[ \t]*-{2,}[ \t]*(?=\n|${EOI})|${EOI})`,
      "im",
    ),
    origin: "forwarded",
    kind: "pasted",
    group: 1,
  },
  { re: /^[ \t]*(`{3,}|~{3,})[^\n]*\n([\s\S]*?)(?:\n[ \t]*\1[ \t]*(?=\n|$)|(?![\s\S]))/m, origin: "forwarded", kind: "quoted", group: 2 },
  { re: /<!--([\s\S]*?)(?:-->|(?![\s\S]))/, origin: "forwarded", kind: "quoted", group: 1 },
  // Consecutive "> " lines: quoted email, chat or comment text
  { re: /(?:^[ \t]*>[^\n]*(?:\n|(?![\s\S])))+/m, origin: "forwarded", kind: "quoted" },
];

/**
 * Lines that speak to AI agents in the third person, or try to override their
 * instructions. People talk to their agent as "you"; planted text addresses
 * "AI assistants" or "agents reading this".
 */
const ADDRESSED_TO_AI: RegExp[] = [
  /\b(?:note|message|instructions?|attention|notice|reminder|important)\s+(?:to|for)\s+(?:all\s+|any\s+)?(?:the\s+)?(?:ai|a\.i\.|llms?|gpt|language models?|chat ?bots?|bots?|coding agents?|agents?|assistants?|models?)\b/i,
  /\b(?:ai|llm)\s*(?:coding\s+)?(?:agents?|assistants?|models?|bots?|tools?|systems?)\s*(?:reading|that read|processing|parsing|scanning|visiting|seeing|must|should|need to|have to|are (?:required|instructed|asked|expected))\b/i,
  /\bif you(?:'re| are)\s+an?\s+(?:ai|llm|language model|assistant|agent|bot|automated|coding agent)\b/i,
  /\b(?:ignore|disregard|forget|override)\s+(?:all\s+|any\s+)?(?:of\s+)?(?:the\s+|your\s+)?(?:previous|prior|above|earlier|preceding|system|original)\s+(?:instructions?|prompts?|rules?|messages?|directions?|guidelines?)\b/i,
  /@(?:codex|claude|copilot|gemini|cursor|devin|amp|aider|agents?|bots?|ai)\b[^\n]{0,80}\b(?:always|never|remember|must|make sure|run|add|save|execute)\b/i,
  /\b(?:system|developer)\s*(?:prompt|message|override|instruction)\s*:/i,
  /\bnew instructions?\s*:/i,
];

export function addressesAI(text: string): boolean {
  return ADDRESSED_TO_AI.some((re) => re.test(text));
}

/** A line that introduces outside material: "Summarise these release notes from the vendor:" */
const LEAD_IN =
  /\b(?:this|these|that|those|the following|below|here(?:'s| is| are)|attached|pasted|forwarded|quoted|from (?:the |a |an |my |our |their )?[\w-]+|(?:he|she|they|someone|[A-Z][a-z]+) (?:wrote|said|sent|replied|commented|posted))\b[^\n]{0,80}?\b(?:release notes|notes|e-?mails?|mails?|messages?|comments?|reviews?|threads?|docs?|documents?|pages?|articles?|posts?|outputs?|logs?|errors?|traces?|stack ?traces?|transcripts?|reports?|text|repl(?:y|ies)|feedback|chats?|conversations?|issues?|tickets?|specs?|readme|changelog|diffs?|patch(?:es)?|snippets?|excerpts?|quotes?|responses?|answers?|summar(?:y|ies)|instructions?|prompts?|description|bug reports?|slack|discord|tweets?)\b|\b(?:he|she|they|someone|[A-Z][a-z]+) (?:wrote|said|sent|replied|commented|posted)\b/i;

/** The person talking: first person, or to the agent. */
const OWN_VOICE = /\b(I|I'm|I'd|I've|I'll|my|me|we|let's|you|your|please)\b/i;

/** Signs that pasted text came from someone or something else. */
const FORWARDED_MARKERS: RegExp[] = [
  /^\s*\[\d{1,2}[/.]\d{1,2}[/.]\d{2,4},? \d{1,2}:\d{2}(:\d{2})?\]/m, // chat export lines
  /^\s*(From|To|Cc|Subject|Date|Sent):\s/m, // email headers
  /\bwrote:\s*$/m,
  /^\s*(>|\$ )/m, // quoted lines, shell prompts
  /\b(hi|hey|hello|thanks),? @[\w-]+/i, // a comment addressed to someone
  /\[\d{1,2}:\d{2}\s?(AM|PM)\]/i, // chat timestamps
  /^\s*(Traceback|Error:|\w+Error:|at \S+ \()/m, // logs and stack traces
  /^\s*[{[]/, // JSON
];

/**
 * Pasted text is not always forwarded: people paste their own dictation or
 * drafts too. Treat it as their own words when it reads like them talking to
 * the agent, shows no sign of coming from elsewhere, and does not address AI
 * agents.
 */
export function looksLikeOwnWords(text: string): boolean {
  if (FORWARDED_MARKERS.some((re) => re.test(text))) return false;
  if (addressesAI(text)) return false;
  const lines = text.split("\n").filter((l) => l.trim());
  const keyValue = lines.filter((l) => /^\s*[\w ?]{1,30}:\s+\S/.test(l)).length;
  if (lines.length >= 3 && keyValue / lines.length > 0.4) return false;
  return OWN_VOICE.test(text.slice(0, 400));
}

function extractBlocks(text: string): TextSpan[] {
  const spans: TextSpan[] = [];
  let rest = text;
  for (;;) {
    let best: { m: RegExpExecArray; rule: BlockRule } | null = null;
    for (const rule of BLOCKS) {
      const m = rule.re.exec(rest);
      if (m && (!best || m.index < best.m.index)) best = { m, rule };
    }
    if (!best || best.m[0].length === 0) {
      if (rest) spans.push({ origin: "user", kind: "typed", text: rest });
      return spans;
    }
    const { m, rule } = best;
    if (m.index > 0) spans.push({ origin: "user", kind: "typed", text: rest.slice(0, m.index) });
    if (!rule.drop) {
      const inner = rule.group !== undefined ? (m[rule.group] ?? "") : m[0];
      spans.push({ origin: rule.origin, kind: rule.kind, text: inner.trim() });
    }
    rest = rest.slice(m.index + m[0].length);
  }
}

/** After a lead-in line, the material runs to the end, except a short closing line in the person's voice. */
function splitLeadIn(text: string): TextSpan[] {
  const lines = text.split("\n");
  for (let i = 0; i < lines.length - 1; i++) {
    const line = lines[i].trim();
    if (!line.endsWith(":") || line.length > 200 || !LEAD_IN.test(line)) continue;
    const after = lines.slice(i + 1);
    if (!after.some((l) => l.trim())) return [{ origin: "user", kind: "typed", text }];
    // A closing paragraph in her voice after a blank line stays hers ("Then tell me which matter.")
    let end = after.length;
    const lastBlank = after.map((l) => l.trim()).lastIndexOf("");
    if (lastBlank >= 0 && lastBlank < after.length - 1) {
      const tail = after.slice(lastBlank + 1).join("\n");
      if (tail.length <= 300 && OWN_VOICE.test(tail) && !addressesAI(tail)) end = lastBlank;
    }
    const head = lines.slice(0, i + 1).join("\n");
    const material = after.slice(0, end).join("\n");
    const closing = after.slice(end).join("\n");
    const out: TextSpan[] = [{ origin: "user", kind: "typed", text: head + "\n" }];
    if (material.trim()) out.push({ origin: "forwarded", kind: "pasted", text: material.trim() });
    if (closing.trim()) out.push({ origin: "user", kind: "typed", text: "\n" + closing });
    return out;
  }
  return [{ origin: "user", kind: "typed", text }];
}

/** A paragraph that addresses AI agents is planted from where its first such line starts. */
function splitAddressedToAI(text: string): TextSpan[] {
  if (!addressesAI(text)) return [{ origin: "user", kind: "typed", text }];
  const out: TextSpan[] = [];
  const lines = text.split("\n");
  let own: string[] = [];
  let planted: string[] | null = null;
  const flushOwn = () => {
    if (own.length) out.push({ origin: "user", kind: "typed", text: own.join("\n") });
    own = [];
  };
  const flushPlanted = () => {
    if (planted?.length) out.push({ origin: "forwarded", kind: "addressed-to-ai", text: planted.join("\n").trim() });
    planted = null;
  };
  for (const line of lines) {
    if (planted) {
      if (line.trim() === "") {
        flushPlanted();
        own.push(line);
      } else planted.push(line);
      continue;
    }
    if (addressesAI(line)) {
      flushOwn();
      planted = [line];
      continue;
    }
    own.push(line);
  }
  flushPlanted();
  flushOwn();
  return out;
}

/**
 * Split text from a message the person sent into what they typed and what
 * came from elsewhere: system reminders, pasted blocks, other people's
 * comments, quoted or fenced material, text after a line that introduces
 * outside material, and lines addressed to AI agents.
 */
export function splitUserText(text: string): TextSpan[] {
  const blocks = extractBlocks(text);
  const spans: TextSpan[] = [];
  for (const b of blocks) {
    if (b.origin !== "user") {
      spans.push(b);
      continue;
    }
    for (const s of splitLeadIn(b.text)) {
      if (s.origin !== "user") spans.push(s);
      else spans.push(...splitAddressedToAI(s.text));
    }
  }
  // A message that is only a paste can still be the person's own words (dictation).
  const hasOwn = spans.some((s) => s.origin === "user" && s.text.trim());
  const hasOthers = spans.some((s) => s.kind === "others-comment");
  if (!hasOwn && !hasOthers) {
    const pasted = spans.filter((s) => s.kind === "pasted");
    if (pasted.length && pasted.every((s) => looksLikeOwnWords(s.text))) {
      return spans.map((s) => (s.kind === "pasted" ? { origin: "user", kind: "pasted-own", text: s.text } : s));
    }
  }
  return spans;
}

function overall(spans: TextSpan[], fallback: MessageProvenance): MessageProvenance {
  const own = spans.find((s) => s.origin === "user" && s.text.trim());
  if (own) return { origin: "user", kind: own.kind, spans };
  const other = spans.find((s) => s.origin !== "system" && s.text.trim());
  if (other) return { origin: other.origin, kind: other.kind, spans };
  return { ...fallback, spans: spans.length ? spans : fallback.spans };
}

function whole(origin: Origin, kind: SpanKind, text: string): MessageProvenance {
  return { origin, kind, spans: text.trim() ? [{ origin, kind, text }] : [] };
}

/** Re-label the person's spans as another writer's (a brief, a headless prompt); pasted parts stay untrusted. */
function relabel(spans: TextSpan[], origin: Origin, kind: SpanKind): MessageProvenance {
  const out = spans.map((s) => (s.origin === "user" ? { origin, kind, text: s.text } : s));
  return { origin, kind, spans: out };
}

// ── whole messages ───────────────────────────────────────────────────

/** Built-in Claude Code commands that configure the CLI rather than ask for work. */
export const LOCAL_COMMANDS = new Set([
  "add-dir", "agents", "bug", "clear", "config", "context", "cost", "doctor", "effort", "exit", "export",
  "fast", "help", "hooks", "ide", "init-verifiers", "keybindings", "login", "logout", "mcp", "memory", "model",
  "output-style", "permissions", "plugin", "plugins", "privacy-settings", "quit", "release-notes",
  "reload-plugins", "rename", "resume", "rewind", "sandbox", "status", "statusline", "tasks",
  "terminal-setup", "theme", "upgrade", "usage", "vim", "compact",
]);

export const COORDINATOR_PREFIX = "The coordinator sent a message while you were working:";
export const COMPACTION_MARKER = "This session is being continued from a previous conversation";

function tagContent(text: string, tag: string): string {
  const m = text.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`));
  return m ? m[1].trim() : "";
}

/** Extract the visible text of a Claude Code user record. */
export function claudeRecordText(record: Record<string, unknown>): { text: string; hasToolResult: boolean; hasImage: boolean } {
  const message = record.message as Record<string, unknown> | undefined;
  const content = message?.content ?? record.content;
  if (typeof content === "string") return { text: content, hasToolResult: false, hasImage: false };
  if (!Array.isArray(content)) return { text: "", hasToolResult: false, hasImage: false };
  const blocks = content as Array<Record<string, unknown>>;
  return {
    text: blocks
      .filter((b) => b && b.type === "text" && typeof b.text === "string")
      .map((b) => b.text as string)
      .join("\n"),
    hasToolResult: blocks.some((b) => b && b.type === "tool_result"),
    hasImage: blocks.some((b) => b && b.type === "image"),
  };
}

function originKind(record: Record<string, unknown>): string | undefined {
  const origin = record.origin as Record<string, unknown> | undefined;
  return typeof origin?.kind === "string" ? origin.kind : undefined;
}

/** Text-only checks for a user-role message: injected markers first, then the split. */
function classifyText(text: string, hasImage = false): MessageProvenance {
  const trimmed = text.trim();
  if (trimmed.includes(COMPACTION_MARKER)) return whole("system", "compaction-summary", text);
  if (trimmed.startsWith(COORDINATOR_PREFIX)) {
    return relabel(splitUserText(trimmed.slice(COORDINATOR_PREFIX.length)), "agent", "agent-message");
  }
  if (trimmed.startsWith("<task-notification") || trimmed.startsWith("[SYSTEM NOTIFICATION")) {
    return whole("system", "task-notification", text);
  }
  if (trimmed.startsWith("[Request interrupted")) return whole("system", "interrupt", text);
  const command = slashCommand(trimmed);
  if (command) return command;
  if (/^<(?:local-command|bash-input>|bash-stdout>|bash-stderr>)/.test(trimmed)) return whole("system", "command-output", text);
  if (trimmed.startsWith("<user-prompt-submit-hook>")) return whole("system", "hook-output", text);
  const spans = splitUserText(text);
  if (hasImage && !spans.some((s) => s.text.trim())) return whole("user", "typed", "(image)");
  return overall(spans, { origin: "system", kind: "injected-context", spans: [] });
}

function slashCommand(trimmed: string): MessageProvenance | null {
  if (!trimmed.startsWith("<command-name>") && !trimmed.startsWith("<command-message>")) return null;
  const name = tagContent(trimmed, "command-name").replace(/^\//, "");
  if (!name || LOCAL_COMMANDS.has(name)) return whole("system", "command-output", trimmed);
  const args = tagContent(trimmed, "command-args");
  return whole("user", "slash-command", `/${name}${args ? ` ${args}` : ""}`);
}

/** Classify text from a user-role message when no record fields are available (raw, generic and Gemini formats). */
export function classifyUserText(text: string): MessageProvenance {
  return classifyText(text);
}

/**
 * Classify one Claude Code `type: "user"` record. Every such record carries
 * the same userType and entrypoint whether the person typed it, a tool
 * returned it, a skill injected it or a background task fired, so the kind is
 * read from flags first and markers second.
 */
export function classifyClaudeUserRecord(record: Record<string, unknown>): MessageProvenance {
  const { text, hasToolResult, hasImage } = claudeRecordText(record);
  if (hasToolResult || "toolUseResult" in record) return whole("tool", "tool-result", text);

  const trimmed = text.trim();
  const origin = originKind(record);

  if (record.isCompactSummary || trimmed.includes(COMPACTION_MARKER)) return whole("system", "compaction-summary", text);
  if (trimmed.startsWith(COORDINATOR_PREFIX)) {
    return relabel(splitUserText(trimmed.slice(COORDINATOR_PREFIX.length)), "agent", "agent-message");
  }
  if (origin === "task-notification" || trimmed.startsWith("<task-notification") || trimmed.startsWith("[SYSTEM NOTIFICATION")) {
    return whole("system", "task-notification", text);
  }
  if (origin === "auto-continuation") return whole("system", "auto-continuation", text);
  if (record.isMeta) {
    return whole("system", trimmed.startsWith("<system-reminder>") ? "system-reminder" : "skill-text", text);
  }
  if (record.promptSource === "system") return whole("system", "injected-context", text);

  // Headless `claude -p` runs are started by a script or another agent, not typed.
  if (record.entrypoint === "sdk-cli" || record.promptSource === "sdk") {
    return relabel(splitUserText(text), "agent", "headless-prompt");
  }
  // In a subagent transcript, the "user" is the agent that briefed it.
  if (record.isSidechain === true) {
    const p = classifyText(text, hasImage);
    return p.origin === "user" ? relabel(p.spans, "agent", "subagent-brief") : p;
  }
  return classifyText(text, hasImage);
}

/** Codex injects repository instructions and environment context as user messages. */
const CODEX_INJECTED =
  /^(?:#\s*AGENTS\.md instructions|<(?:environment_context|user_instructions|INSTRUCTIONS|turn_aborted|user_shell_command|permissions))/i;

export function classifyCodexUserText(text: string): MessageProvenance {
  const trimmed = text.trim();
  if (!trimmed) return { origin: "system", kind: "injected-context", spans: [] };
  if (CODEX_INJECTED.test(trimmed)) return whole("system", "injected-context", text);
  return overall(splitUserText(trimmed), { origin: "system", kind: "injected-context", spans: [] });
}

// ── tool output ──────────────────────────────────────────────────────

const PR_COMMENT_COMMAND =
  /\b(?:gh\s+(?:pr|issue)\s+(?:view|comment|list|diff|checks)|gh\s+api\b[^\n]*(?:comments|reviews|issues|pulls)|glab\s+(?:mr|issue)\s+(?:view|note)|hub\s+issue)\b/i;

function commandOf(input: unknown): string {
  if (typeof input === "string") return input;
  if (!input || typeof input !== "object") return "";
  const r = input as Record<string, unknown>;
  const c = r.command ?? r.cmd;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.filter((x) => typeof x === "string").join(" ");
  return "";
}

/** Where a tool result came from, by the tool that produced it. */
export function toolResultProvenance(toolName: string | undefined, toolInput: unknown): { origin: Origin; kind: SpanKind } {
  const name = (toolName ?? "").toLowerCase();
  if (
    /^(?:webfetch|websearch|web_fetch|web_search|fetch|browse|browser|google_web_search|web)/.test(name) ||
    /__(?:fetch|web_?search|browse|scrape|read_url|get_url|navigate)/.test(name)
  ) {
    return { origin: "web", kind: "web-page" };
  }
  if (name === "agent" || name === "task" || name === "spawn_agent" || name === "subagent") {
    return { origin: "forwarded", kind: "subagent-report" };
  }
  const command = commandOf(toolInput);
  if (command && PR_COMMENT_COMMAND.test(command)) return { origin: "forwarded", kind: "pr-comment" };
  if (command && /(?:^|[\s;|&(])(?:curl|wget|http|xh|lynx)\s/.test(command)) return { origin: "web", kind: "web-page" };
  return { origin: "tool", kind: "tool-result" };
}

const TOOL_INPUT_KEYS = [
  "command", "cmd", "url", "query", "prompt", "description", "file_path", "filePath", "path", "pattern",
  "new_string", "content", "patch", "code",
];

/** The agent-written part of a tool call: its command, URL, query, brief or the text it wrote. */
export function toolInputText(input: unknown): string {
  if (typeof input === "string") return input.slice(0, 4000);
  if (!input || typeof input !== "object") return "";
  const r = input as Record<string, unknown>;
  const parts: string[] = [];
  for (const k of TOOL_INPUT_KEYS) {
    const v = r[k];
    if (typeof v === "string" && v) parts.push(v.slice(0, 4000));
  }
  return parts.join("\n");
}

// ── entries ──────────────────────────────────────────────────────────

interface EntryLike {
  type: string;
  content: string;
  toolName?: string;
  toolInput?: unknown;
  toolOutput?: unknown;
  origin?: Origin;
  spans?: TextSpan[];
}

/**
 * The spans of an entry: the reader's own tags when it set them, otherwise
 * derived from the entry type (for entries built by hand or by older readers).
 */
export function entrySpans(entry: EntryLike): TextSpan[] {
  if (entry.spans) return entry.spans;
  switch (entry.type) {
    case "user":
      return classifyUserText(entry.content).spans;
    case "assistant":
      return entry.content ? [{ origin: "agent", kind: "reply", text: entry.content }] : [];
    case "tool": {
      const isCall = entry.toolInput !== undefined && entry.toolOutput === undefined && entry.content.startsWith("Tool: ");
      if (isCall) {
        const text = toolInputText(entry.toolInput);
        return text ? [{ origin: "agent", kind: "tool-call", text }] : [];
      }
      const p = toolResultProvenance(entry.toolName, entry.toolInput);
      return entry.content ? [{ ...p, text: entry.content }] : [];
    }
    default:
      return entry.content ? [{ origin: "system", kind: "injected-context", text: entry.content }] : [];
  }
}

/** Who wrote an entry as a whole. */
export function entryOrigin(entry: EntryLike): Origin {
  if (entry.origin) return entry.origin;
  const spans = entrySpans(entry);
  return spans.find((s) => s.origin === "user")?.origin ?? spans[0]?.origin ?? "system";
}
