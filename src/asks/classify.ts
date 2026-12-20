/**
 * Decide who wrote a user-role message in an agent transcript.
 *
 * In Claude Code logs, every `type: "user"` entry carries the same `userType`
 * and `entrypoint`, whether the person typed it, a tool returned it, a skill
 * injected it, or a background task fired. The kind has to be read from flags
 * and markers instead. See docs in README (`sheal asks`).
 */

export type UserEntryKind =
  /** The person typed it (or ran a slash command). */
  | "me"
  /** Text the person pasted or relayed from someone else, with no words of their own. */
  | "forwarded"
  /** An agent asking another agent (subagent brief or coordinator message). */
  | "agent"
  /** Task notifications, background events, auto-continuation. */
  | "automation"
  /** "[Request interrupted by user]". */
  | "interrupt"
  /** Tool results, injected skill/system text, compaction summaries, command output. */
  | "skip";

export interface ClassifiedEntry {
  kind: UserEntryKind;
  /** The ask text with injected and forwarded blocks removed (for "forwarded": the forwarded text). */
  text: string;
  /** Forwarded text found inside the message, if any. */
  forwarded?: string;
}

const SKIP: ClassifiedEntry = { kind: "skip", text: "" };

/** Built-in Claude Code commands that configure the CLI rather than ask for work. */
const LOCAL_COMMANDS = new Set([
  "add-dir", "agents", "bug", "clear", "config", "context", "cost", "doctor", "effort", "exit", "export",
  "fast", "help", "hooks", "ide", "init-verifiers", "keybindings", "login", "logout", "mcp", "memory", "model",
  "output-style", "permissions", "plugin", "plugins", "privacy-settings", "quit", "release-notes",
  "reload-plugins", "rename", "resume", "rewind", "sandbox", "status", "statusline", "tasks",
  "terminal-setup", "theme", "upgrade", "usage", "vim", "compact",
]);

const COORDINATOR_PREFIX = "The coordinator sent a message while you were working:";
const COMPACTION_MARKER = "This session is being continued from a previous conversation";

/** Extract the visible text of a Claude Code user entry. */
export function claudeEntryText(entry: Record<string, unknown>): { text: string; hasToolResult: boolean; hasImage: boolean } {
  const message = entry.message as Record<string, unknown> | undefined;
  const content = message?.content ?? entry.content;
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

function originKind(entry: Record<string, unknown>): string | undefined {
  const origin = entry.origin as Record<string, unknown> | undefined;
  return typeof origin?.kind === "string" ? origin.kind : undefined;
}

function tagContent(text: string, tag: string): string {
  const m = text.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`));
  return m ? m[1].trim() : "";
}

/**
 * Split a message into the person's own words, pasted blocks, and blocks
 * written by other people (comments left on their pages).
 */
export function separateForwarded(text: string): { own: string; forwarded: string; pasted: string; others: string } {
  const pasted: string[] = [];
  const others: string[] = [];
  const own = text
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "")
    // Claude Code writes the closing tag with the id repeated: </pasted_content id="...">
    .replace(/<pasted_content\b[^>]*>([\s\S]*?)<\/pasted_content\b[^>]*>/g, (_m, inner: string) => {
      pasted.push(inner.trim());
      return "";
    })
    .replace(/<artifact-content-authored-by-others\b[^>/]*>([\s\S]*?)<\/artifact-content-authored-by-others\b[^>]*>/g, (_m, inner: string) => {
      others.push(inner.trim());
      return "";
    })
    .replace(/<artifact-content-authored-by-others\s*\/>/g, "")
    .replace(/\[Image(?: #\d+)?(?:: [^\]]*)?\]/g, "")
    .trim();
  const p = pasted.filter(Boolean).join("\n\n");
  const o = others.filter(Boolean).join("\n\n");
  return { own, pasted: p, others: o, forwarded: [p, o].filter(Boolean).join("\n\n") };
}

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
const OWN_VOICE = /\b(I|I'm|I'd|I've|I'll|my|me|we|let's|you|your|please)\b/i;

/**
 * Pasted text is not always forwarded: people paste their own dictation or
 * drafts too. Treat it as their own words when it reads like them talking to
 * the agent and shows no sign of coming from elsewhere.
 */
export function looksLikeOwnWords(text: string): boolean {
  if (FORWARDED_MARKERS.some((re) => re.test(text))) return false;
  const lines = text.split("\n").filter((l) => l.trim());
  const keyValue = lines.filter((l) => /^\s*[\w ?]{1,30}:\s+\S/.test(l)).length;
  if (lines.length >= 3 && keyValue / lines.length > 0.4) return false;
  return OWN_VOICE.test(text.slice(0, 400));
}

export function classifyClaudeUserEntry(entry: Record<string, unknown>): ClassifiedEntry {
  const { text, hasToolResult, hasImage } = claudeEntryText(entry);
  if (hasToolResult || "toolUseResult" in entry) return SKIP;

  const trimmed = text.trim();
  const origin = originKind(entry);

  if (entry.isCompactSummary || trimmed.includes(COMPACTION_MARKER)) return SKIP;

  if (trimmed.startsWith(COORDINATOR_PREFIX)) {
    return { kind: "agent", text: separateForwarded(trimmed.slice(COORDINATOR_PREFIX.length)).own };
  }

  if (
    origin === "task-notification" ||
    origin === "auto-continuation" ||
    trimmed.startsWith("<task-notification") ||
    trimmed.startsWith("[SYSTEM NOTIFICATION")
  ) {
    return { kind: "automation", text: trimmed };
  }

  if (entry.isMeta) return SKIP;

  if (trimmed.startsWith("[Request interrupted")) return { kind: "interrupt", text: "" };

  if (trimmed.startsWith("<command-name>") || trimmed.startsWith("<command-message>")) {
    const name = tagContent(trimmed, "command-name").replace(/^\//, "");
    if (!name || LOCAL_COMMANDS.has(name)) return SKIP;
    const args = tagContent(trimmed, "command-args");
    return { kind: "me", text: `/${name}${args ? ` ${args}` : ""}` };
  }

  if (
    trimmed.startsWith("<local-command") ||
    trimmed.startsWith("<bash-input>") ||
    trimmed.startsWith("<bash-stdout>") ||
    trimmed.startsWith("<bash-stderr>") ||
    trimmed.startsWith("<user-prompt-submit-hook>")
  ) {
    return SKIP;
  }

  // Headless `claude -p` runs are started by a script or another agent, not typed.
  if (entry.entrypoint === "sdk-cli" || entry.promptSource === "sdk") {
    const { own, forwarded } = separateForwarded(text);
    return own || forwarded ? { kind: "agent", text: own || forwarded } : SKIP;
  }

  const { own, forwarded, pasted, others } = separateForwarded(text);
  if (own) return forwarded ? { kind: "me", text: own, forwarded } : { kind: "me", text: own };
  if (!others && pasted && looksLikeOwnWords(pasted)) return { kind: "me", text: pasted };
  if (forwarded) return { kind: "forwarded", text: forwarded, forwarded };
  if (hasImage) return { kind: "me", text: "(image)" };
  return SKIP;
}

/** Codex injects repository instructions and environment context as user messages. */
export function classifyCodexUserText(text: string): ClassifiedEntry {
  const trimmed = text.trim();
  if (!trimmed) return SKIP;
  if (
    /^#\s*AGENTS\.md instructions/i.test(trimmed) ||
    /^<(environment_context|user_instructions|INSTRUCTIONS|turn_aborted|user_shell_command|permissions)/i.test(trimmed)
  ) {
    return SKIP;
  }
  const { own, forwarded } = separateForwarded(trimmed);
  if (own) return forwarded ? { kind: "me", text: own, forwarded } : { kind: "me", text: own };
  if (forwarded) return { kind: "forwarded", text: forwarded, forwarded };
  return SKIP;
}
