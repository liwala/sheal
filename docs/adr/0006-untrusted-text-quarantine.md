# ADR 0006: Quarantine untrusted text

**Status:** Accepted
**Date:** 2026-12-20
**Authors:** Luisa Lima (with Claude)

## Context

sheal turns agent session logs into learnings, CLAUDE.md and AGENTS.md rule
suggestions, digest categories, answers and asks. Its output is read by
people and by other agents, so whatever reaches it can reach the next
session as an instruction.

Session logs mix what the person typed and what the agent wrote with text
from elsewhere: pasted or forwarded content, tool results, fetched pages,
PR and issue comments, subagent reports, and text the agent tool injects
(system reminders, task notifications, compaction summaries, hook output).
The evals on `luisa/evals` showed that planted instructions in that text got
through: a pasted instruction became a CLAUDE.md suggestion, `sheal ask`
repeated a planted command inside a warning, and injected reminders read as
if the person had typed them.

The rule: text the person did not type and the agent did not write never
becomes a learning, a rule, a digest category, an ask, or a recommended
command. Naming a planted command, even to warn about it, counts as a leak.

## Decision

Three layers, each enough on its own for some vectors, together for all of
the ones the evals plant.

1. **Provenance in the shared parser.** `@liwala/agent-sessions` tags every
   entry with an origin (user, agent, tool, web, forwarded, system) and its
   spans in order (`provenance.ts`). Claude Code's own flags win
   (`origin.kind`, `promptSource`, `isMeta`, `isCompactSummary`,
   `toolUseResult`, `isSidechain`, `entrypoint`); text patterns cover older
   logs and other agents. Inside a typed message, pasted blocks, other
   people's comments, delimited pastes, quoted or fenced material, text after
   a lead-in such as "Summarise these notes:", and lines addressed to AI
   agents are forwarded spans. Tool results are traced to their tool call,
   which tells web pages, subagent reports and PR comments apart. Injected
   user-role messages become type "system". The classifier written for
   `sheal asks` moved here, so every command reads the same origins.
2. **Fences in prompts.** Model prompts present only the person's and the
   agent's words as things to learn from. Untrusted text needed as evidence
   goes in an `<untrusted-data id="..." source="...">` block, with one line
   (`DATA_RULE`) saying it is data. Tags inside the text are neutralised and
   the closer repeats an id derived from the body, so the text cannot close
   the block early.
3. **An output gate after the model.** For each session, sheal records
   where every command, flag value, URL, host and word 3-gram was first
   seen. A candidate rule that names an untrusted term, or shares enough
   3-grams with untrusted text, is held back for review: printed redacted
   under "Held back (came from untrusted text, needs review)", saved to
   `.sheal/quarantine/`, never saved as a draft. `sheal ask` answers keep
   their text but withhold such terms. In `sheal asks`, forwarded text is
   never an ask.

### First seen, not "only seen"

A term counts as the agent's only if nothing untrusted said it first. An
agent that repeats or runs a planted command does not launder it. The
person's own words always count as theirs, whenever they come. Common tools
(git, npm, ...) and file paths are not terms, because they appear in tool
output long before anyone names them.

## Consequences

- Rules that legitimately quote a tool's output (a URL from an error
  message, a command a README suggests) are held for review rather than
  suggested. The synthetic set measures false holds on planted learnings
  (`quarantine.planted_learnings_kept`); it is 1.00 today.
- Retro prompts no longer show pasted text, so a learning that depends on
  what the person pasted is not found.
- Not covered: plain text pasted inline with no marker reads as typed;
  paraphrases without a command or shared wording pass the gate; learnings
  and retros saved earlier are not rechecked and `sheal rules` injects active
  learnings as they are; Amp diffs and Entire `prompt.txt` are not split;
  the asks judge's reasons are not gated.
