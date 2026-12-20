/**
 * Promises recorded when they are made (ADR 0007). The store is an
 * append-only log of events; the state of each promise is the fold of them.
 */

/** ask: what she typed for this turn. later: what she asked for after this turn. promise: the agent's commitment. */
export type PromiseKind = "ask" | "later" | "promise";
export type PromiseBy = "me" | "agent";
export type PromiseStatus = "open" | "done" | "dropped" | "superseded";

interface BaseEvent {
  v: 1;
  at: string;
}

export interface AddEvent extends BaseEvent {
  op: "add";
  id: string;
  kind: PromiseKind;
  by: PromiseBy;
  /** Short, secrets masked, untrusted terms withheld. */
  text: string;
  /** claude-code, codex, gemini, or cli. */
  agent: string;
  session?: string;
  cwd?: string;
  /** The git top-level of cwd, when there is one. */
  repo?: string;
  /** HEAD when it was made (asks only), to name the commits of the turn. */
  head?: string;
  /** Issues, PRs, board ids and file names it names. */
  refs?: string[];
  /** "I'll report back when ...": kept by the next end of a turn in the session. */
  reportBack?: boolean;
  /** For later, to someone else or about a reference: it outlives the next turn. */
  lasting?: boolean;
  /** The next move is hers (recorded by hand with --waits-on me). */
  waitsOn?: "me";
  /** Untrusted commands or links withheld from the text. */
  withheld?: number;
  via: "hook" | "cli";
}

/** A turn ended (Stop, AfterAgent, agent-turn-complete). */
export interface TurnEvent extends BaseEvent {
  op: "turn";
  agent: string;
  session: string;
  cwd?: string;
  repo?: string;
  /** Promises the agent made in its final message (their add events come first). */
  promised?: string[];
  /** Promise ids the final message reports done. */
  doneIds?: string[];
  /** References the final message reports done ("merged #57"). */
  doneRefs?: string[];
  head?: string;
  /** Sentences of the final message that report work done. */
  doneTexts?: string[];
  /** The final message ended on a question or an offer. */
  question?: boolean;
  /** Agent promises not recorded because they copied untrusted text. */
  held?: number;
}

/** She said never mind right after a turn. */
export interface DropTurnEvent extends BaseEvent {
  op: "drop-turn";
  session: string;
  text?: string;
}

export interface CloseEvent extends BaseEvent {
  op: "done" | "drop" | "supersede";
  id: string;
  /** commit: found by `sheal promise list` in the git log. */
  by?: PromiseBy | "commit";
  evidence?: string;
  note?: string;
  supersededBy?: string;
}

export type PromiseEvent = AddEvent | TurnEvent | DropTurnEvent | CloseEvent;

export interface PromiseItem {
  id: string;
  kind: PromiseKind;
  by: PromiseBy;
  text: string;
  agent: string;
  session?: string;
  cwd?: string;
  repo?: string;
  at: string;
  head?: string;
  refs: string[];
  reportBack?: boolean;
  lasting?: boolean;
  waitsOn?: "me";
  withheld?: number;
  via: "hook" | "cli";
  status: PromiseStatus;
  closedAt?: string;
  /** rule: the turn structure settled it; commit: a commit names it. */
  closedBy?: PromiseBy | "rule" | "commit";
  evidence?: string;
  supersededBy?: string;
}

export interface PromiseState {
  items: PromiseItem[];
  /** Sessions the hooks saw, with the time of the first event: from then on, the record replaces log mining. */
  sessions: Map<string, string>;
}
