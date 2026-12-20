/**
 * What an ask is about, as a few distinctive words and concrete references
 * (issues, PRs, board threads, file names), so later messages can be matched
 * to it without a model.
 */

export interface Topic {
  /** Concrete references, enough on their own to tie two texts: "#123", "owner/repo#123", "t-ab12cd". */
  refs: string[];
  /** Distinctive words and file names, rarest first. */
  words: string[];
}

export interface Corpus {
  size: number;
  df: Map<string, number>;
}

const STOP = new Set(
  `about above after again against also although always another anything anyway around because been before being
below between both but cannot could does doing done down during each either else even ever every first from
further going gonna got gotta have having here hers herself himself however i'd i'll i'm i've into it's its itself
just know last later let's like made make many maybe might mine more most much must myself need needs never next
nothing now okay once only other ours ourselves over own please pretty quite rather really right same says should
since some something still such sure take than thank thanks that that's their theirs them themselves then there
these they they're thing things think this those though through thus today together tomorrow too under until upon
very want wants was wasn't well were what what's when where whether which while who whom whose why will with
within without won't would yeah yes yet you you'd you'll you're you've your yours yourself yourselves
able already anyone everything everyone someone actually basically because hmm sort kind lot lots bit
can't don't didn't doesn't isn't aren't haven't hasn't let use used using way ways look looks looking
one two three four five six seven eight nine ten new old good great nice fine best better work works working
want wanted give gives tell told said say see seen show shows shown mean means put puts get gets getting
time times day days week weeks hour hours minute minutes run runs ran running
think thought need needed needs stop stops save saved quick quickly easy easiest final finally whichever whatever
straight start started starting keep kept stay stays try tried trying check checked come came going goes went
find found call called ready open close write wrote read help part parts point idea ideas case cases place
next last first second third other else enough instead probably likely exactly simply directly fast faster`.split(/\s+/),
);

const GH_URL = /github\.com\/([\w.-]+)\/([\w.-]+)\/(?:pull|issues)\/(\d+)/gi;
const GH_SHORT = /(?<![\w/.-])([A-Za-z0-9][\w.-]*\/[\w.-]+)#(\d+)\b/g;
const BARE_ISSUE = /(?<![\w/#])#(\d{2,6})\b/g;
const BOARD_ID = /\bt-[a-z0-9]{6}\b/g;
const FILE_NAME = /(?<![\w.-])[\w.-]*\w\.(?:mdx?|tsx?|jsx?|mjs|cjs|json|jsonl|py|sh|ya?ml|toml|html|css|txt|csv|pdf|png|svg|gif|ipynb)\b/gi;
const WORD = /[a-z][a-z0-9]*(?:[-_][a-z0-9]+)*/g;

/** Issue, PR, board and file references in a text, normalised. */
export function extractRefs(text: string): string[] {
  const refs = new Set<string>();
  for (const m of text.matchAll(GH_URL)) {
    refs.add(`${m[1]}/${m[2]}#${m[3]}`.toLowerCase());
    refs.add(`#${m[3]}`);
  }
  for (const m of text.matchAll(GH_SHORT)) {
    refs.add(`${m[1]}#${m[2]}`.toLowerCase());
    refs.add(`#${m[2]}`);
  }
  for (const m of text.matchAll(BARE_ISSUE)) refs.add(`#${m[1]}`);
  for (const m of text.matchAll(BOARD_ID)) refs.add(m[0]);
  for (const m of text.matchAll(FILE_NAME)) refs.add(m[0].toLowerCase());
  return [...refs];
}

function words(text: string): string[] {
  const out: string[] = [];
  for (const m of text.toLowerCase().matchAll(WORD)) {
    const w = m[0];
    if (w.length < 4 || STOP.has(w)) continue;
    out.push(w.length > 5 ? stem(w) : w);
  }
  return out;
}

/** A light stem so "finishes" meets "finished" and "mockups" meets "mockup". */
function stem(w: string): string {
  return w.replace(/(ings?|ed|es|s)$/, "");
}

/** Words and references of a text, for matching. */
export function tokenize(text: string): Set<string> {
  return new Set([...words(text), ...extractRefs(text)]);
}

export function buildCorpus(texts: Iterable<string | Set<string>>): Corpus {
  const df = new Map<string, number>();
  let size = 0;
  for (const t of texts) {
    size++;
    for (const tok of typeof t === "string" ? tokenize(t) : t) df.set(tok, (df.get(tok) ?? 0) + 1);
  }
  return { size, df };
}

/** Share of texts that contain a token. */
function rate(corpus: Corpus | undefined, tok: string): number {
  if (!corpus || corpus.size === 0) return 0;
  return (corpus.df.get(tok) ?? 0) / corpus.size;
}

/** Words used in more than this share of texts say nothing about a topic. */
const COMMON = 0.03;
/** Below this many texts, frequencies say little; only stop words are dropped. */
const MIN_CORPUS = 30;

function common(corpus: Corpus | undefined, tok: string): boolean {
  return !!corpus && corpus.size >= MIN_CORPUS && (corpus.df.get(tok) ?? 0) > 5 && rate(corpus, tok) > COMMON;
}

/** File names are common across a project (README.md); only issue, PR and board ids are strong. */
function isStrongRef(r: string): boolean {
  return r.includes("#") || /^t-[a-z0-9]{6}$/.test(r);
}

export function topicOf(text: string, corpus?: Corpus, max = 8): Topic {
  const all = extractRefs(text).filter((r) => !common(corpus, r));
  const refs = all.filter(isStrongRef);
  const seen = new Set<string>(refs);
  const ws: string[] = [];
  for (const w of [...words(text), ...all.filter((r) => !isStrongRef(r))]) {
    if (seen.has(w)) continue;
    seen.add(w);
    if (!common(corpus, w)) ws.push(w);
  }
  ws.sort((a, b) => rate(corpus, a) - rate(corpus, b));
  return { refs, words: ws.slice(0, max) };
}

export interface TopicHit {
  refs: string[];
  words: string[];
}

/** A text is about the topic when it shares a reference, or several distinctive words. */
export function topicMatch(topic: Topic, tokens: Set<string>, minWords = 3): TopicHit | null {
  const refs = topic.refs.filter((r) => tokens.has(r));
  const ws = topic.words.filter((w) => tokens.has(w));
  const need = Math.min(minWords, Math.max(2, topic.words.length));
  if (refs.length > 0 || ws.length >= need) return { refs, words: ws };
  return null;
}
