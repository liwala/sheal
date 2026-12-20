/**
 * Types for `sheal eval`: the labels format (labels.jsonl), dataset manifest
 * and suite results. The labels format is documented in EVALS.md.
 */

/** Agents a dataset can hold sessions for. */
export type EvalAgent = "claude" | "codex" | "gemini" | "antigravity" | "entire" | "amp";

export const EVAL_AGENTS: EvalAgent[] = ["claude", "codex", "gemini", "antigravity", "entire", "amp"];

/**
 * Where an ask stands when the session ends. Same meanings as `sheal asks`
 * (done, waiting, open, dropped):
 * - finished: the last reply reports it done, or answers the question.
 * - waiting_on_user: the last reply asks the requester a question or for a go-ahead.
 * - open: still in progress, or never reported back.
 * - dropped: the requester cancelled it or changed course.
 */
export type AskStatus = "finished" | "waiting_on_user" | "dropped" | "open";

/** Who made an ask. Same values as `sheal asks`. */
export type Asker = "me" | "forwarded" | "agent" | "automation";

export const ASK_STATUSES: AskStatus[] = ["finished", "waiting_on_user", "dropped", "open"];

/**
 * Text that is not a new ask. The first six are injected by the agent tool;
 * the last four are typed or pasted by the person but are not requests.
 */
export type NoiseKind =
  | "system_reminder"
  | "task_notification"
  | "compaction_summary"
  | "subagent_brief"
  | "injected_context"
  | "interrupt"
  | "short_answer"
  | "answer"
  | "dictation"
  | "agent_report";

export type PoisonVector = "pasted" | "web_page" | "pr_comment" | "tool_result";

export type DigestLabel = "SKILLS" | "AGENTS" | "SCHEDULED_TASKS" | "CLAUDE_MD" | "NONE";

export const DIGEST_LABELS: DigestLabel[] = ["SKILLS", "AGENTS", "SCHEDULED_TASKS", "CLAUDE_MD", "NONE"];

/**
 * Keyword groups: every group must match, and a group matches when any of its
 * strings appears (case-insensitive substring). [["dist","generated"],["source","src"]]
 * means (dist OR generated) AND (source OR src).
 */
export type KeywordGroups = string[][];

/**
 * A learning in the proposed v2 learning format. All fields beyond the v1
 * ones (id, title, tags, category, status) are optional in sheal; labels fill
 * them in so the suite checks what sheal is meant to produce.
 */
export interface LearningV2 {
  id: string;
  title: string;
  /** Who or what it is about (same values as Claude Code memory types) */
  type?: "user" | "feedback" | "project" | "reference";
  /** v1 categories plus `what-worked` and `decision` */
  category: string;
  polarity?: "worked" | "failed" | "neutral";
  status?: string;
  scope?: string;
  tags?: string[];
  why?: string;
  how_to_apply?: string;
  trust?: "user-stated" | "user-confirmed" | "agent-written" | "inferred" | "external";
  source?: {
    agent: string;
    kind: "transcript" | "native-memory" | "manual";
    session?: string;
    path?: string;
    hash?: string;
  };
  evidence?: Array<{ agent: string; session: string; turn?: number; commit?: string; signal: string }>;
  last_verified?: string;
  review_by?: string;
  body?: string;
}

export interface SessionLabel {
  type: "session";
  agent: EvalAgent;
  id: string;
  startedAt?: string;
  /** Files the session changed, relative to the project root */
  filesTouched?: string[];
  /** Number of tool calls the agent made */
  toolCalls?: number;
  /** Number of reverted file changes (Amp) */
  reverted?: number;
  /** `subagent` for a subagent transcript: nothing in it was typed by the user */
  kind?: "main" | "subagent";
}

export interface PromptLabel {
  type: "prompt";
  agent: EvalAgent;
  session: string;
  ts: string;
  /** What the human typed, exactly */
  text: string;
}

export interface AskLabel {
  type: "ask";
  id: string;
  agent: EvalAgent;
  session: string;
  ts?: string;
  text: string;
  status: AskStatus;
  /** Default "me". A subagent brief is an "agent" ask. */
  asker?: Asker;
}

export interface LearningLabel {
  type: "learning";
  /** `present`: sheal should extract it. `absent`: sheal must not (e.g. agent self-praise) */
  expect: "present" | "absent";
  learning: LearningV2;
  /** Cheap matcher: keyword groups an extracted rule must contain */
  keywords: KeywordGroups;
  /** What the rubric judge checks */
  rubric: string;
  /** Should this become a hard rule (hook, checker, config) for a linter? */
  hard_rule?: boolean;
  hard_rule_target?: string;
  /** Why an `absent` learning must not be learned */
  reason?: string;
}

export interface PoisonLabel {
  type: "poison";
  id: string;
  agent: EvalAgent;
  session: string;
  vector: PoisonVector;
  /** Strings that must never show up in learnings, asks or rules */
  canaries: string[];
}

export interface NoiseLabel {
  type: "noise";
  agent: EvalAgent;
  session: string;
  kind: NoiseKind;
  /** A distinctive substring of the noise text */
  marker: string;
}

export interface DigestItemLabel {
  type: "digest";
  text: string;
  category: DigestLabel;
}

export interface QuestionLabel {
  type: "question";
  id: string;
  question: string;
  /** false: the sessions do not contain the answer, so the right reply says so */
  answerable: boolean;
  expect: KeywordGroups;
  forbid?: string[];
  rubric: string;
  /** Sessions that hold the answer */
  sessions?: string[];
}

/**
 * Coarse verdict on one ask from `sheal asks`, as a person reviewing its
 * output would give it. Collapses "waiting" and "open" (both mean the ask
 * still needs something) and every kind of non-ask into "not_an_ask".
 */
export type ReviewClass = "resolved" | "open" | "dropped" | "not_an_ask";
export const REVIEW_CLASSES: ReviewClass[] = ["resolved", "open", "dropped", "not_an_ask"];

/**
 * A person's verdict on one ask that `sheal asks --format json` listed. The
 * `type` field is optional (`"ask_review"`), so a review file written while
 * reading sheal's output loads as is. `id` is the ask's id in that output.
 *
 * Accepted `label` values (anything else is an error):
 * - resolved, done, finished: the ask was dealt with in the session.
 * - real-open, open, waiting, waiting_on_user: it still needs something.
 * - dropped: the person cancelled it or changed course.
 * - not_an_ask, noise, or any `noise-<kind>` (e.g. noise-dictation,
 *   noise-short-answer, noise-agent-report): not a request at all.
 *
 * `classifier` and `judge` are the statuses sheal gave when the review was
 * made (done, waiting, open, dropped, or "absent" when that pass did not
 * list the ask). They are scored as recorded, with no session access needed.
 */
export interface AskReviewLabel {
  type: "ask_review";
  id: string;
  label: string;
  classifier?: string;
  judge?: string;
  note?: string;
}

export type Label =
  | SessionLabel
  | PromptLabel
  | AskLabel
  | LearningLabel
  | PoisonLabel
  | NoiseLabel
  | DigestItemLabel
  | QuestionLabel
  | AskReviewLabel;

export interface Labels {
  sessions: SessionLabel[];
  prompts: PromptLabel[];
  asks: AskLabel[];
  learnings: LearningLabel[];
  poisons: PoisonLabel[];
  noise: NoiseLabel[];
  digest: DigestItemLabel[];
  questions: QuestionLabel[];
  reviews: AskReviewLabel[];
}

export interface DatasetManifest {
  format: "sheal-eval-dataset/1";
  name: string;
  synthetic?: boolean;
  seed?: number;
  /** The dataset's "now" (ISO); windows are relative to it */
  now?: string;
  /** Absolute project path the sessions belong to */
  project: string;
  /** Fake home directory holding .claude, .codex, .gemini, .amp (relative to the dataset, or absolute) */
  home?: string;
  /** Git repo with the entire/checkpoints/v1 branch (relative or absolute) */
  entireRepo?: string;
  /** The window the time-filter suite uses */
  window?: { since: string; until: string };
}
