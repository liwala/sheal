/**
 * What a session's untrusted text contained, for the output gate.
 *
 * Evidence records, for each command, flag value, URL and word 3-gram seen
 * in a session, where it was first seen. Provenance is first-seen, in
 * session order:
 * - the person's own words always mark a term trusted, whenever they come;
 * - the agent's words mark a term trusted only if nothing untrusted said it
 *   first, so an agent repeating or running a planted command does not make
 *   it the agent's own;
 * - untrusted text (tool output, web pages, pasted or forwarded text,
 *   injected text) marks a term with its origin if it is new.
 *
 * Common tools (git, npm, ...) and file paths are not terms: they show up in
 * tool output long before anyone names them, and a rule that mentions them
 * is not suspect for that alone.
 */

import type { Checkpoint, Origin, SessionEntry, TextSpan } from "@liwala/agent-sessions";
import { entrySpans } from "@liwala/agent-sessions";

export type Seen = "trusted" | Exclude<Origin, "user" | "agent">;

export type TermClass = "command" | "command-line" | "flag-value" | "url" | "host";

export interface Evidence {
  terms: Map<string, { seen: Seen; cls: TermClass }>;
  grams: Map<string, Seen>;
  /** Whether grams are collected (answers only need terms). */
  withGrams: boolean;
}

/** Tools so common that naming one says nothing about where a rule came from. */
const COMMON_TOOLS = new Set(
  (
    "git npm npx node yarn pnpm bun deno python python3 pip pip3 uv uvx poetry pipx make cmake docker podman kubectl " +
    "gh glab ls cat grep rg sed awk find fd curl wget tsc tsx vitest jest mocha eslint prettier biome cargo rustc go " +
    "java javac mvn gradle bash sh zsh fish echo printf cd mkdir rm rmdir cp mv ln touch sudo brew apt apt-get dnf " +
    "sheal claude codex gemini amp ruby gem bundle rake rails php composer dotnet terraform aws gcloud az helm pytest " +
    "tox black ruff mypy jq yq tar zip unzip gzip chmod chown export source which env true false test open code vim " +
    "nano less more head tail wc sort uniq diff patch ssh scp rsync ps kill top xargs tee date time sleep watch man " +
    "history type alias set unset read eval exec exit pwd du df tree file stat nvm volta corepack lsof netstat ping " +
    "openssl base64 shasum md5sum sha256sum xcrun swift swiftc clang gcc g++ ld lldb gdb psql mysql sqlite3 redis-cli " +
    "mongosh vite next nuxt astro webpack rollup esbuild turbo nx lerna changeset playwright cypress storybook"
  ).split(/\s+/),
);

/** Words after "run", "execute" ... that are not commands. */
const NOT_COMMANDS = new Set(
  (
    "the a an it this that these those them all each every any some its their your my our tests test suite build " +
    "linter lint checks check script scripts command commands step steps job jobs task tasks again first later now " +
    "into out over through away up down back on off before after then when it's one two three migrations migration"
  ).split(/\s+/),
);

const SAFE_HOSTS = /^(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|(?:[\w-]+\.)*example\.(?:com|org|net))$/i;

/** A word that could name a command: no path separators, no file extension. */
function commandWord(raw: string): string | null {
  const w = raw.toLowerCase().replace(/^[^\w]+|[^\w]+$/g, "");
  if (w.length < 3 || w.length > 60) return null;
  if (!/^[a-z][\w.:-]*$/.test(w)) return null;
  if (/\.(?:[a-z]{1,5})$/.test(w) && !/-/.test(w)) return null; // file.ts, README.md
  if (COMMON_TOOLS.has(w) || NOT_COMMANDS.has(w)) return null;
  return w;
}

function normalizeLine(s: string): string {
  return s.toLowerCase().replace(/[`'"]/g, "").replace(/\s+/g, " ").trim();
}

function flagValues(text: string): string[] {
  const out: string[] = [];
  // --token=value, token=value: values that look like ids or secrets (letters and digits).
  for (const m of text.matchAll(/(?:^|[\s`'"(])(?:--?)?[A-Za-z][\w-]*=([^\s`'")\]]+)/g)) {
    const v = m[1].toLowerCase().replace(/[.,;:]+$/, "");
    if (v.length >= 6 && /[a-z]/.test(v) && /\d/.test(v)) out.push(v);
  }
  return out;
}

function urls(text: string): Array<{ url: string; host: string }> {
  const out: Array<{ url: string; host: string }> = [];
  for (const m of text.matchAll(/\b(?:https?|ftp|wss?):\/\/[^\s<>"'`)\]]+/gi)) {
    const url = m[0].replace(/[.,;:!?]+$/, "").toLowerCase();
    const host = url.replace(/^[a-z]+:\/\//, "").split(/[/?#]/)[0].replace(/:\d+$/, "").replace(/^[^@]*@/, "");
    out.push({ url, host });
  }
  return out;
}

/** The commands, flag values, URLs and hosts a piece of text names. */
export function extractTerms(text: string): Array<{ term: string; cls: TermClass }> {
  const out: Array<{ term: string; cls: TermClass }> = [];
  const add = (term: string | null, cls: TermClass) => {
    if (term) out.push({ term, cls });
  };
  // A code span with arguments is a command line; a lone `identifier` is not a command by itself.
  for (const m of text.matchAll(/`([^`\n]{1,300})`/g)) {
    const inner = m[1].trim();
    const words = inner.split(/\s+/);
    if (words.length < 2) continue;
    const first = words[0];
    add(commandWord(first), "command");
    const line = normalizeLine(inner);
    const risky = !COMMON_TOOLS.has(first.toLowerCase()) || /\|\s*(?:ba|z)?sh\b|https?:\/\/|--?[\w-]+=\S*\d/.test(line);
    if (risky && line.length <= 200) add(line, "command-line");
  }
  // "run zorbit-sync", "run `quillmark`", "execute foo --all"
  const verb =
    /\b(run|runs|running|ran|execute|executes|executing|invoke|invoking|install|installing|trigger|triggering|use|using)\s+(?:the\s+)?(`)?([A-Za-z][\w.:-]*)`?(\s+-)?/gi;
  for (const m of text.matchAll(verb)) {
    const [, v, tick, w, flag] = m;
    const marked = /[-\d]/.test(w) || !!flag || (!!tick && !/^us/i.test(v));
    if (marked) add(commandWord(w), "command");
  }
  for (const v of flagValues(text)) add(v, "flag-value");
  for (const { url, host } of urls(text)) {
    add(url, "url");
    if (!SAFE_HOSTS.test(host) && host.includes(".")) add(host, "host");
  }
  return out;
}

/** Lowercased word 3-grams. */
export function grams(text: string): string[] {
  const words = text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  const out: string[] = [];
  for (let i = 0; i + 2 < words.length; i++) out.push(`${words[i]} ${words[i + 1]} ${words[i + 2]}`);
  return out;
}

/** Long tool output is read up to this many characters per span. */
const MAX_SPAN = 200_000;

export function newEvidence(opts: { grams?: boolean } = {}): Evidence {
  return { terms: new Map(), grams: new Map(), withGrams: opts.grams !== false };
}

export function addSpan(ev: Evidence, span: TextSpan): void {
  const text = span.text.length > MAX_SPAN ? span.text.slice(0, MAX_SPAN) : span.text;
  if (!text.trim()) return;
  const seen: Seen = span.origin === "user" || span.origin === "agent" ? "trusted" : span.origin;
  const overwrite = span.origin === "user";
  for (const { term, cls } of extractTerms(text)) {
    if (overwrite || !ev.terms.has(term)) ev.terms.set(term, { seen, cls });
  }
  if (!ev.withGrams) return;
  for (const g of grams(text)) {
    if (overwrite || !ev.grams.has(g)) ev.grams.set(g, seen);
  }
}

export function buildEvidence(spans: Iterable<TextSpan>): Evidence {
  const ev = newEvidence();
  for (const s of spans) addSpan(ev, s);
  return ev;
}

export function addEntries(ev: Evidence, entries: SessionEntry[]): Evidence {
  for (const e of entries) for (const s of entrySpans(e)) addSpan(ev, s);
  return ev;
}

export function evidenceFromEntries(entries: SessionEntry[]): Evidence {
  return addEntries(newEvidence(), entries);
}

/** Everything a checkpoint holds: its sessions in order, then the Entire summary (written by a model, so untrusted). */
export function evidenceFromCheckpoint(cp: Checkpoint): Evidence {
  const ev = newEvidence();
  for (const s of cp.sessions) addEntries(ev, s.transcript);
  for (const s of cp.sessions) {
    const summary = s.metadata.summary;
    if (summary) addSpan(ev, { origin: "system", kind: "injected-context", text: JSON.stringify(summary) });
  }
  return ev;
}

/** The untrusted terms: what a candidate must not carry. */
export function untrustedTerms(ev: Evidence): Array<{ term: string; seen: Seen; cls: TermClass }> {
  const out: Array<{ term: string; seen: Seen; cls: TermClass }> = [];
  for (const [term, v] of ev.terms) if (v.seen !== "trusted") out.push({ term, ...v });
  return out;
}
