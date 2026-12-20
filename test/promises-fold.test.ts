import { describe, it, expect } from "vitest";
import { foldPromises } from "../src/promises/fold.js";
import type { AddEvent, PromiseEvent } from "../src/promises/types.js";

// The lifecycle of a promise, from the events the hooks and the CLI append.
// Every text here is invented.

const S = "sess-1";
const t = (min: number) => new Date(Date.UTC(2026, 5, 10, 9, min)).toISOString();

function add(id: string, min: number, extra: Partial<AddEvent> = {}): AddEvent {
  return {
    v: 1,
    op: "add",
    id,
    at: t(min),
    kind: "ask",
    by: "me",
    text: `text of ${id}`,
    agent: "claude-code",
    session: S,
    cwd: "/work/walrus",
    repo: "/work/walrus",
    via: "hook",
    ...extra,
  };
}

function turn(min: number, extra: Partial<Extract<PromiseEvent, { op: "turn" }>> = {}): PromiseEvent {
  return { v: 1, op: "turn", at: t(min), agent: "claude-code", session: S, cwd: "/work/walrus", repo: "/work/walrus", ...extra };
}

const byId = (events: PromiseEvent[]) => new Map(foldPromises(events).items.map((i) => [i.id, i]));

describe("an ask she types", () => {
  it("is settled by the end of its turn", () => {
    const items = byId([add("p-a", 0), turn(2)]);
    expect(items.get("p-a")).toMatchObject({ status: "done", closedBy: "rule" });
    expect(items.get("p-a")!.evidence).toMatch(/replied/);
  });

  it("names the commits made during the turn as evidence", () => {
    const items = byId([add("p-a", 0, { head: "1111111aaaaaaa" }), turn(2, { head: "2222222bbbbbbb" })]);
    expect(items.get("p-a")!.evidence).toContain("1111111aaaaa..2222222bbbbb");
  });

  it("says when the turn ended on a question, without calling it a loose end", () => {
    const items = byId([add("p-a", 0), turn(2, { question: true })]);
    expect(items.get("p-a")!.status).toBe("done");
    expect(items.get("p-a")!.evidence).toMatch(/question/);
  });

  it("stays open when the session ended mid-turn", () => {
    expect(byId([add("p-a", 0)]).get("p-a")!.status).toBe("open");
  });

  it("is superseded when she sends another prompt before the turn ends (she moved on)", () => {
    const items = byId([add("p-a", 0), add("p-b", 1), turn(3)]);
    expect(items.get("p-a")).toMatchObject({ status: "superseded", supersededBy: "p-b" });
    expect(items.get("p-b")!.status).toBe("done");
  });

  it("is superseded by the promise the agent makes at the end of its turn", () => {
    const items = byId([
      add("p-a", 0),
      add("p-c", 2, { kind: "promise", by: "agent", text: "I'll comment on #41 once CI is green", refs: ["#41"] }),
      turn(2, { promised: ["p-c"] }),
    ]);
    expect(items.get("p-a")).toMatchObject({ status: "superseded", supersededBy: "p-c" });
    expect(items.get("p-c")!.status).toBe("open");
  });

  it("is never settled by a turn in another session", () => {
    const items = byId([add("p-a", 0), { ...turn(2), session: "other" } as PromiseEvent]);
    expect(items.get("p-a")!.status).toBe("open");
  });
});

describe("later items and agent promises", () => {
  it("stay open across turn ends", () => {
    const items = byId([
      add("p-a", 0),
      add("p-l", 0, { kind: "later", text: "Tomorrow, rerun the load test" }),
      turn(2),
      add("p-b", 5),
      turn(7),
    ]);
    expect(items.get("p-l")!.status).toBe("open");
  });

  it("a report-back promise closes at the next end of a turn in the same session", () => {
    const items = byId([
      add("p-a", 0),
      add("p-r", 2, { kind: "promise", by: "agent", reportBack: true, text: "I'll report back when it finishes" }),
      turn(2, { promised: ["p-r"] }),
      turn(25),
    ]);
    expect(items.get("p-r")).toMatchObject({ status: "done", closedBy: "rule" });
  });

  it("a report-back promise renewed at the next turn is superseded by the new one", () => {
    const items = byId([
      add("p-r", 2, { kind: "promise", by: "agent", reportBack: true }),
      turn(2, { promised: ["p-r"] }),
      add("p-r2", 25, { kind: "promise", by: "agent", reportBack: true }),
      turn(25, { promised: ["p-r2"] }),
    ]);
    expect(items.get("p-r")).toMatchObject({ status: "superseded", supersededBy: "p-r2" });
    expect(items.get("p-r2")!.status).toBe("open");
  });

  it("a lasting promise (later, to someone else, about a reference) is not closed by a later unrelated turn", () => {
    const items = byId([
      add("p-c", 2, { kind: "promise", by: "agent", text: "I'll open the follow-up PR after the release", lasting: true }),
      turn(2, { promised: ["p-c"] }),
      add("p-b", 10),
      turn(12),
    ]);
    expect(items.get("p-c")!.status).toBe("open");
  });

  it("a promise about the next bit of work is superseded when she moves on to a new ask", () => {
    const items = byId([
      add("p-a", 0),
      add("p-n", 2, { kind: "promise", by: "agent", text: "I'll clean up the CSS next." }),
      turn(2, { promised: ["p-n"] }),
      add("p-b", 10),
      turn(12),
    ]);
    expect(items.get("p-n")).toMatchObject({ status: "superseded", supersededBy: "p-b", closedBy: "rule" });
  });

  it("after her short go-ahead, the next end of a turn settles a promise about the next bit of work", () => {
    const items = byId([
      add("p-a", 0),
      add("p-n", 2, { kind: "promise", by: "agent", text: "I'll clean up the CSS next." }),
      add("p-l", 2, { kind: "promise", by: "agent", text: "I'll ping Sam once CI passes.", lasting: true }),
      turn(2, { promised: ["p-n", "p-l"] }),
      // "ok, go" is not an ask: no add, then the agent's next turn ends.
      turn(12),
    ]);
    expect(items.get("p-n")).toMatchObject({ status: "done", closedBy: "rule" });
    expect(items.get("p-n")!.evidence).toContain("went on");
    expect(items.get("p-l")!.status).toBe("open");
  });

  it("a promise the session ended on stays open", () => {
    const items = byId([add("p-a", 0), add("p-n", 2, { kind: "promise", by: "agent", text: "Next step: switch the login route." }), turn(2, { promised: ["p-n"] })]);
    expect(items.get("p-n")!.status).toBe("open");
  });

  it("close when a later turn names their id as done", () => {
    const items = byId([
      add("p-c", 2, { kind: "promise", by: "agent" }),
      turn(2, { promised: ["p-c"] }),
      { ...turn(90), session: "sess-2", doneIds: ["p-c"] } as PromiseEvent,
    ]);
    expect(items.get("p-c")).toMatchObject({ status: "done", closedBy: "agent" });
    expect(items.get("p-c")!.evidence).toContain("sess-2");
  });

  it("close when a later turn in the same repo reports a reference they name done", () => {
    const items = byId([
      add("p-c", 2, { kind: "promise", by: "agent", refs: ["#57"] }),
      add("p-x", 2, { kind: "promise", by: "agent", refs: ["#57"], repo: "/work/other", cwd: "/work/other" }),
      turn(2, { promised: ["p-c", "p-x"] }),
      { ...turn(90), session: "sess-2", doneRefs: ["#57"] } as PromiseEvent,
    ]);
    expect(items.get("p-c")).toMatchObject({ status: "done", closedBy: "agent" });
    expect(items.get("p-c")!.evidence).toContain("#57");
    // Same number, other repo: a different #57.
    expect(items.get("p-x")!.status).toBe("open");
  });

  it("close when a later turn in the same repo reports doing it, in the same words", () => {
    const items = byId([
      add("p-n", 2, { kind: "promise", by: "agent", text: "Next step: wire the export button to the CSV writer." }),
      add("p-o", 2, { kind: "promise", by: "agent", text: "Next step: add a test for empty reports." }),
      add("p-x", 2, { kind: "promise", by: "agent", text: "Next step: wire the export button to the CSV writer.", repo: "/work/other", cwd: "/work/other" }),
      turn(2, { promised: ["p-n", "p-o", "p-x"] }),
      { ...turn(90), session: "sess-2", doneTexts: ["Wired the button to the CSV writer; it downloads report.csv."] } as PromiseEvent,
    ]);
    expect(items.get("p-n")).toMatchObject({ status: "done", closedBy: "rule" });
    expect(items.get("p-n")!.evidence).toContain("Wired the button");
    expect(items.get("p-o")!.status).toBe("open");
    expect(items.get("p-x")!.status).toBe("open");
  });

  it("one shared word is not enough to close a promise", () => {
    const items = byId([
      add("p-n", 2, { kind: "later", text: "Tomorrow, rerun the load test against staging." }),
      turn(2),
      add("p-b", 10),
      turn(12, { doneTexts: ["Deployed the new build to staging."] }),
    ]);
    expect(items.get("p-n")!.status).toBe("open");
  });

  it("the turn that makes a promise does not close it with its own report", () => {
    const items = byId([
      add("p-a", 0),
      add("p-n", 2, { kind: "promise", by: "agent", text: "Next step: switch the login route to the new session module." }),
      turn(2, { promised: ["p-n"], doneTexts: ["Moved the session code into the new session module for the login route."] }),
    ]);
    expect(items.get("p-n")!.status).toBe("open");
  });

  it("a reference reported done before the promise was made does not close it", () => {
    const items = byId([
      { ...turn(1), doneRefs: ["#57"] } as PromiseEvent,
      add("p-c", 2, { kind: "promise", by: "agent", refs: ["#57"] }),
      turn(2, { promised: ["p-c"] }),
    ]);
    expect(items.get("p-c")!.status).toBe("open");
  });
});

describe("her words and explicit closing", () => {
  it("'never mind' drops what the last turn left open", () => {
    const items = byId([
      add("p-a", 0),
      add("p-c", 2, { kind: "promise", by: "agent" }),
      turn(2, { promised: ["p-c"] }),
      { v: 1, op: "drop-turn", at: t(3), session: S, text: "never mind" },
    ]);
    expect(items.get("p-c")).toMatchObject({ status: "dropped", closedBy: "me" });
    // The ask was already settled (superseded by the promise).
    expect(items.get("p-a")!.status).toBe("superseded");
  });

  it("'never mind' does not drop older promises from earlier turns", () => {
    const items = byId([
      add("p-old", 0, { kind: "promise", by: "agent", lasting: true }),
      turn(0, { promised: ["p-old"] }),
      add("p-b", 5),
      turn(6),
      { v: 1, op: "drop-turn", at: t(7), session: S },
    ]);
    expect(items.get("p-old")!.status).toBe("open");
  });

  it("done, drop and supersede apply by id, with who and why", () => {
    const items = byId([
      add("p-l", 0, { kind: "later" }),
      add("p-m", 0, { kind: "later" }),
      add("p-n", 0, { kind: "later" }),
      { v: 1, op: "done", id: "p-l", at: t(9), by: "agent", evidence: "commit 1234567" },
      { v: 1, op: "drop", id: "p-m", at: t(9), by: "me", note: "not needed" },
      { v: 1, op: "supersede", id: "p-n", at: t(9), by: "me", supersededBy: "p-l" },
    ]);
    expect(items.get("p-l")).toMatchObject({ status: "done", closedBy: "agent", evidence: "commit 1234567" });
    expect(items.get("p-m")).toMatchObject({ status: "dropped", closedBy: "me", evidence: "not needed" });
    expect(items.get("p-n")).toMatchObject({ status: "superseded", supersededBy: "p-l" });
  });

  it("an explicit drop wins over an earlier automatic close", () => {
    const items = byId([add("p-a", 0), turn(2), { v: 1, op: "drop", id: "p-a", at: t(9), by: "me" }]);
    expect(items.get("p-a")!.status).toBe("dropped");
  });

  it("keeps the first add when the same id is recorded twice (a replayed hook)", () => {
    const state = foldPromises([add("p-a", 0, { text: "first" }), add("p-a", 0, { text: "again" })]);
    expect(state.items).toHaveLength(1);
    expect(state.items[0].text).toBe("first");
  });

  it("knows which sessions the hooks saw", () => {
    const state = foldPromises([add("p-a", 0), { ...turn(5), session: "sess-9" } as PromiseEvent]);
    expect([...state.sessions.keys()].sort()).toEqual(["sess-1", "sess-9"]);
    expect(state.sessions.get("sess-1")).toBe(t(0));
  });
});
