import { describe, it, expect, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { applyPromises } from "../src/promises/asks.js";
import { foldPromises } from "../src/promises/fold.js";
import { replayClaudeTranscript } from "../src/promises/replay.js";
import { appendEvents } from "../src/promises/store.js";
import type { Ask } from "../src/asks/loader.js";
import type { AddEvent, PromiseEvent } from "../src/promises/types.js";

// How `sheal asks` reads the recorded promises, and the replay of a Claude
// Code transcript through the hooks. Every text here is invented.

const at = (min: number) => new Date(Date.UTC(2026, 5, 10, 9, min)).toISOString();

function ask(id: string, min: number, extra: Partial<Ask> = {}): Ask {
  return {
    id,
    timestamp: at(min),
    agent: "claude-code",
    project: "walrus",
    cwd: "/work/walrus",
    sessionId: "s1",
    asker: "me",
    text: `ask ${id}`,
    followUps: [],
    status: "done",
    reason: "completion report",
    evidence: "",
    judgedBy: "heuristic",
    looseEnd: false,
    ...extra,
  };
}

function add(id: string, min: number, extra: Partial<AddEvent> = {}): AddEvent {
  return { v: 1, op: "add", id, at: at(min), kind: "ask", by: "me", text: `text ${id}`, agent: "claude-code", session: "s1", cwd: "/work/walrus", via: "hook", ...extra };
}
const turn = (min: number, extra: Record<string, unknown> = {}): PromiseEvent =>
  ({ v: 1, op: "turn", at: at(min), agent: "claude-code", session: "s1", cwd: "/work/walrus", ...extra }) as PromiseEvent;

describe("sheal asks with recorded promises", () => {
  it("in a session the hooks saw, an ask with nothing open is not a loose end, whatever mining guessed", () => {
    const asks = [ask("a1", 0, { status: "waiting", class: "blocking-decision", looseEnd: true, reason: "ended on a question" })];
    const state = foldPromises([add("p-1", 0), turn(2, { question: true })]);
    const { asks: out } = applyPromises(asks, state);
    expect(out[0].looseEnd).toBe(false);
    expect(out[0].closure?.source).toBe("promise");
  });

  it("an open promise from an ask makes it a loose end, named by its id", () => {
    const asks = [ask("a1", 0)];
    const state = foldPromises([
      add("p-1", 0),
      add("p-2", 0, { kind: "later", text: "Tomorrow, rerun the load test" }),
      turn(2),
    ]);
    const { asks: out } = applyPromises(asks, state);
    expect(out[0].looseEnd).toBe(true);
    expect(out[0].reason).toContain("p-2");
    expect(out[0].promises?.map((p) => p.id)).toEqual(["p-1", "p-2"]);
  });

  it("an agent promise belongs to the ask whose turn made it; once done, the ask is settled", () => {
    const asks = [ask("a1", 0), ask("a2", 10)];
    const events: PromiseEvent[] = [
      add("p-1", 0),
      add("p-c", 2, { kind: "promise", by: "agent", text: "I'll comment on #41 once CI is green", refs: ["#41"], lasting: true }),
      turn(2, { promised: ["p-c"] }),
      add("p-3", 10),
      turn(11),
    ];
    let out = applyPromises(asks, foldPromises(events)).asks;
    expect(out.find((a) => a.id === "a1")).toMatchObject({ looseEnd: true, class: "third-party-promise" });
    expect(out.find((a) => a.id === "a2")!.looseEnd).toBe(false);

    out = applyPromises(asks, foldPromises([...events, { v: 1, op: "done", id: "p-c", at: at(30), by: "agent", evidence: "commented" }])).asks;
    expect(out.find((a) => a.id === "a1")!.looseEnd).toBe(false);
  });

  it("sessions the hooks did not see, and asks from before they started, keep the mining rules", () => {
    const asks = [
      ask("other", 0, { sessionId: "s9", status: "waiting", class: "blocking-decision", looseEnd: true }),
      ask("before", 0, { status: "open", class: "commitment", looseEnd: true }),
    ];
    const state = foldPromises([add("p-1", 20), turn(22)]);
    const { asks: out } = applyPromises(asks, state);
    expect(out.map((a) => a.looseEnd)).toEqual([true, true]);
  });

  it("lists open promises no mined ask holds (added by hand, other agents), filtered by project", () => {
    const state = foldPromises([
      add("p-cli", 0, { kind: "later", agent: "cli", session: undefined, via: "cli", text: "Send the invoice to Ana by Friday", cwd: "/work/walrus" }),
      add("p-gem", 0, { kind: "promise", by: "agent", agent: "gemini", session: "g1", cwd: "/work/otter", text: "I'll add the exporter" }),
    ]);
    const all = applyPromises([], state);
    expect(all.orphans.map((a) => a.id).sort()).toEqual(["p-cli", "p-gem"]);
    expect(all.orphans.every((a) => a.looseEnd)).toBe(true);
    expect(applyPromises([], state, { project: "otter" }).orphans.map((a) => a.id)).toEqual(["p-gem"]);
  });
});

describe("replaying a Claude Code transcript through the hooks", () => {
  let tmp: string;
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  const rec = (type: string, ts: string, content: unknown, extra: Record<string, unknown> = {}) => ({
    type,
    uuid: `${type}-${ts}`,
    timestamp: ts,
    sessionId: "s1",
    cwd: "/work/walrus",
    message: type === "user" ? { role: "user", content } : { role: "assistant", stop_reason: "end_turn", content },
    ...extra,
  });

  it("fires a prompt hook for her typed prompts only, and a stop hook at each end of a turn", async () => {
    tmp = mkdtempSync(join(tmpdir(), "sheal-replay-"));
    const path = join(tmp, "s1.jsonl");
    const lines = [
      rec("user", at(0), "Run the full benchmark suite.", { promptSource: "typed", origin: { kind: "human" } }),
      rec("assistant", at(1), [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "make bench &" } }], { message: { role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "make bench &" } }] } }),
      rec("user", at(1), [{ type: "tool_result", tool_use_id: "t1", content: "started" }], { toolUseResult: {} }),
      rec("assistant", at(2), [{ type: "text", text: "Started it in the background. I'll report back when it finishes." }]),
      rec("user", at(20), "<task-notification>bench done</task-notification>", { promptSource: "system", origin: { kind: "task-notification" } }),
      rec("assistant", at(21), [{ type: "text", text: "The benchmark finished: p95 went from 420ms to 310ms." }]),
      rec("user", at(25), "Tomorrow, rerun it on the big box.", { promptSource: "sdk" }),
    ];
    writeFileSync(path, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    const r = await replayClaudeTranscript(path);
    const state = foldPromises(r.events);
    const kinds = state.items.map((i) => [i.kind, i.status]);
    expect(kinds).toEqual([
      ["ask", "superseded"],
      ["promise", "done"],
    ]);
    expect(r.prompts.map((p) => p.uuid)).toEqual([`user-${at(0)}`]);
  });

  it("fires one stop hook per turn, with the whole final message, as Claude Code does", async () => {
    tmp = mkdtempSync(join(tmpdir(), "sheal-replay-"));
    const path = join(tmp, "s1.jsonl");
    // Claude Code writes each block of a message as its own record, and marks a text block
    // before a tool call end_turn too; the turn ends only at the next prompt.
    const asst = (ts: string, id: string, content: unknown[], stop: string) =>
      rec("assistant", ts, content, { message: { id, role: "assistant", stop_reason: stop, content } });
    const lines = [
      rec("user", at(0), "Regenerate the API docs.", { promptSource: "typed" }),
      asst(at(1), "m1", [{ type: "text", text: "I'll rebuild the schema first." }], "end_turn"),
      asst(at(1), "m1", [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "make docs" } }], "tool_use"),
      rec("user", at(2), [{ type: "tool_result", tool_use_id: "t1", content: "ok" }], { toolUseResult: {} }),
      asst(at(3), "m2", [{ type: "thinking", thinking: "done" }], "end_turn"),
      asst(at(3), "m2", [{ type: "text", text: "Regenerated the API docs from the new schema." }], "end_turn"),
      asst(at(3), "m2", [{ type: "text", text: "I'll ping Sam about the new docs tomorrow." }], "end_turn"),
    ];
    writeFileSync(path, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    const r = await replayClaudeTranscript(path);
    expect(r.stops).toHaveLength(1);
    const items = foldPromises(r.events).items.filter((i) => i.by === "agent");
    expect(items.map((i) => i.text)).toEqual(["I'll ping Sam about the new docs tomorrow."]);
  });

  it("feeds sheal asks end to end: a moved-on question is not a loose end, a promise is", () => {
    tmp = mkdtempSync(join(tmpdir(), "sheal-replay-"));
    const home = join(tmp, "home");
    const now = Date.now();
    const ts = (min: number) => new Date(now - 3 * 86_400_000 + min * 60_000).toISOString();
    const project = join(home, ".claude", "projects", "-work-walrus");
    mkdirSync(project, { recursive: true });
    const lines = [
      rec("user", ts(0), "Draft the changelog entry for 1.4.", { promptSource: "typed", sessionId: "s1" }),
      rec("assistant", ts(1), [{ type: "text", text: "Draft in CHANGELOG.md. Do you want the breaking change first or the features first?" }]),
      rec("user", ts(5), "Now bump the version to 1.4.0 and tag it.", { promptSource: "typed" }),
      rec("assistant", ts(6), [{ type: "text", text: "Bumped to 1.4.0 and tagged v1.4.0. I'll open the follow-up PR for the docs site once the release is out." }]),
    ];
    const path = join(project, "s1.jsonl");
    writeFileSync(path, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    return replayClaudeTranscript(path).then((r) => {
      appendEvents(r.events, join(home, ".sheal", "promises.jsonl"));
      const tsxLoader = join(process.cwd(), "node_modules", "tsx", "dist", "loader.mjs");
      const run = (extra: string[]) =>
        spawnSync(process.execPath, ["--import", tsxLoader, join(process.cwd(), "src", "index.ts"), "asks", "--format", "json", "--no-world", "--all", ...extra], {
          cwd: home,
          env: { ...process.env, HOME: home, NO_COLOR: "1", SHEAL_PROMISES: "" },
          encoding: "utf-8",
        });
      const parse = (out: string) => JSON.parse(out) as { looseEnds: string[]; asks: Array<{ id: string; text: string }> };
      const textOf = (j: ReturnType<typeof parse>) => j.looseEnds.map((id) => j.asks.find((a) => a.id === id)!.text);

      const mined = parse(run(["--no-promises"]).stdout);
      expect(textOf(mined)).toContain("Draft the changelog entry for 1.4.");

      const withPromises = parse(run([]).stdout);
      expect(textOf(withPromises)).not.toContain("Draft the changelog entry for 1.4.");
      expect(textOf(withPromises)).toContain("Now bump the version to 1.4.0 and tag it.");
    });
  });
});
