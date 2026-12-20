# ADR 0007: Record promises when they are made

**Status:** Accepted
**Date:** 2026-12-20
**Authors:** Luisa Lima (with Claude)

## Context

`sheal asks` mines session logs after the fact and guesses what is still
open. Log mining cannot tell "she moved on" from "it was forgotten": an agent
that ends on a question she never answers looks the same whether the
question was moot or the work is stuck. Rounds of precision rules still
left mostly false alarms at the top of the list. The person wants to know what she
asked her agents for and that nothing is left hanging, without false alarms.

## Decision

Record promises at the moment they are made, and keep each one open until
something explicit closes it. "Open and old" then means something.

### What a promise is

| kind | made by | when | example |
| --- | --- | --- | --- |
| `ask` | her | a prompt she types | "Add retries to the fetcher" |
| `later` | her | the part of a prompt that is meant for after this turn | "Tomorrow, rerun the load test", "remind me to ...", "once #41 merges, ..." |
| `promise` | the agent | the end of a turn, in its final message | "I'll comment on #41 once CI is green", "I'll report back when it finishes", "Next step: I'll add the exporter" |

Plus `sheal promise add "<text>"`, for her or for an agent (through the
`promises` skill) to record one by hand. Questions and offers ("Want me to
...?", "Which one do you want?") are never promises: most go moot when she
moves on, and that was the main source of false alarms. Nor is a promise
that waits on her first ("send me the file and I'll convert it", "if this
looks right, I'll ..."): if she never does her part, nothing is owed. Nor
are refusals ("which I will not do"), someone else's words ("the page says
I'll ..."), quoted text, table rows and maybes. An agent that parks a
decision on her records it with `sheal promise add --waits-on me`.
Sequencing inside a turn ("after this, check Y") is part of the `ask`, not a
`later`, and so is her thinking aloud ("maybe we publish tomorrow?").

An agent promise is either **lasting** (for later, to someone else, about a
reference, at a time: "I'll ping Sam once CI passes", "I'll comment on #41")
or about **its next bit of work** ("I'll clean up the CSS next").

Only her own typed words create `ask` and `later`. The hook drops prompts
whose `source` is not the person (Claude Code marks `sdk`, `system`,
wake-ups), then runs the shared provenance split from ADR 0006
(`classifyUserText`, `ownText`): pasted, quoted, forwarded and lead-in
material and lines addressed to AI agents never create a promise. Agent
promises come only from the agent's final message, fenced and quoted text
removed, through the ADR 0006 output gate: a command, flag value or URL first
seen in this turn's tool output, web pages or pasted text is withheld, and a
promise that copies untrusted text is not recorded. Where the hook cannot see
the turn (Codex, Gemini CLI), every command and URL in an agent promise is
withheld.

### Where they live

One user-level, append-only event log: `~/.sheal/promises.jsonl`
(`SHEAL_PROMISES` overrides it). Each line is one event: `add` (id, kind, who,
short text, agent, session, cwd, repo, git HEAD, references), `turn` (a turn
ended: which promises it made, which ids or references it reported done),
`drop-turn` (she said never mind), and `done` / `drop` / `supersede`.
State is the fold of the events, computed when read.

User-level, not per repo: the asks and dismissals stores are already
user-level; a session's working directory is often not a repo, or spans
several; and her words never land in a repo file that could be committed.
Each event names its repo (found by walking up to `.git`) so listing can
filter by project. Append-only: hooks never rewrite the file, concurrent
sessions only append whole lines, and the history doubles as labels.

### How they get created

Hooks, fast and fail-open: a lean entry point (`sheal-promise-hook`), no
network, no model call, no git process (HEAD is read from `.git`), bounded
reads (the last 512 KB of the transcript, the last 256 KB of the store),
every error swallowed, exit code always 0, never a blocking decision.

| Agent | Her words | End of turn |
| --- | --- | --- |
| Claude Code | `UserPromptSubmit` (`prompt`, `source`) | `Stop` (`last_assistant_message`, `transcript_path` for the gate) |
| Codex | `UserPromptSubmit` (`prompt`) in `hooks.json`, or the legacy `notify` (`input-messages`) | `Stop` (`last_assistant_message`), or `notify` (`last-assistant-message`) |
| Gemini CLI | `BeforeAgent` (`prompt`) | `AfterAgent` (`prompt_response`); the hook prints `{}` |

On her prompts, the hook may print one short context block, only when there
is something to say: on the first prompt of a session, the open promises of
this repo; after a turn that made promises, their ids. Each with the command
to close it. This is how an agent learns the ids it can close.
`SHEAL_PROMISES_CONTEXT=0` turns it off.

### How they close

- Explicitly: `sheal promise done <id> --evidence <commit|file|link>`,
  `sheal promise drop <id>`, `sheal promise supersede <id> --by <id>`. Her
  "never mind" right after a turn drops what that turn left open.
- By the turn itself, for `ask`: the turn's end settles it, as done (with the
  commits made during the turn when HEAD moved), or superseded by the
  promise the agent made at that turn's end. An ask followed by another
  prompt before the turn ended is superseded by it (she moved on).
- By the session going on, for the agent's next bit of work (not lasting
  promises): when she sends a new ask instead, it is superseded (she moved
  on); when the next turn ends with no new ask in between ("ok", "go", a
  wake-up), it is done (the agent went on with it). A promise the session
  ended on stays open.
- By evidence anchored on the promise: a later final message that names its
  id, or names the same reference (#123, owner/repo#123, a board id, a file)
  in a sentence that says it is done, or reports doing it in the same words
  (at least two of its words and half of them, in the same repo: "Wired the
  button to the CSV writer" after "Next step: wire the button to the
  writer"); a commit whose message names its id (`Promise: p-1a2b3c4d`, from
  the local git log when listing). A "report back" promise closes at the next
  end of a turn in the same session, unless that turn renews it.

### How `sheal asks` uses them

A session the hooks saw is covered: there, an ask is a loose end only if a
promise that came from it is still open, and nothing else is. Open promises
with no mined ask (added by hand, from agents sheal cannot read, older than
the window) are listed too: an old open promise is the point. Sessions the
hooks did not see keep the mining rules. `--no-promises` turns it off.

### Changed after measuring

The first version recorded every "I'll ..." in a final message and closed
agent promises only by id, reference or report-back. Replayed over real
sessions (a private check; its numbers are not published) it left most agent
promises open, though nearly all had been kept or gone moot. The rules above
(offers that wait on her, lasting versus next work, moving on, matching
words) came from that replay, so it is not a held-out test. The synthetic
numbers are in EVALS.md.

## Alternatives

- **More mining rules, or a model judge over the logs.** The judge reads the
  same evidence and hits the same wall; it also costs a call per item.
- **A model call in the hook** to decide what is a promise. Too slow for a
  hook, needs the network, and puts a model in her prompt path.
- **Per-repo `.sheal/promises.jsonl`.** Rejected for the reasons above.
- **Treating every unanswered question as open.** That is what produced the
  false alarms.

## Consequences

- Precision now depends on promises getting closed. The hooks close what the
  turn structure and anchored evidence settle; the rest depends on agents
  and her running `sheal promise done`. The eval measures both, separately.
- Questions she never answers are no longer loose ends unless an agent
  records them. Decisions an agent parks on her without recording are
  missed; in the private check these were most of the real loose ends.
- An agent's next bit of work is settled when she moves on to another ask.
  If the agent then forgets it, the record does not notice.
- Sessions from before the hooks were installed, and agents without hooks,
  still go through mining.
- Not covered: promises made by subagents; promises made mid-turn and kept
  in the same turn; work done without naming the id, a reference, or a
  commit that names it; the gate does not see tool output from earlier
  turns.
