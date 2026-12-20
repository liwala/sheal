import { describe, it, expect } from "vitest";
import { extractRefs, topicOf, topicMatch, buildCorpus, tokenize } from "../src/asks/topic.js";
import { classifyItem } from "../src/asks/items.js";
import { findChatClosure } from "../src/asks/closure.js";
import type { TimelineEntry } from "../src/asks/closure.js";
import { runWorldChecks, worldArtifacts } from "../src/asks/world.js";
import type { Exec } from "../src/asks/world.js";
import { rankLooseEnds, refineAsks } from "../src/asks/refine.js";
import { confirmLooseEnds } from "../src/asks/judge.js";
import type { Ask } from "../src/asks/loader.js";

// Synthetic asks only. None of this text comes from real session logs.

const T0 = Date.parse("2026-03-10T09:00:00Z");
const iso = (hours: number) => new Date(T0 + hours * 3_600_000).toISOString();

function ask(over: Partial<Ask> = {}): Ask {
  return {
    id: over.id ?? `ask-${Math.random().toString(36).slice(2, 10)}`,
    timestamp: iso(0),
    agent: "claude-code",
    project: "demo-app",
    cwd: "/work/demo-app",
    sessionId: "s1",
    asker: "me",
    text: "Pick a theme for the landing page",
    followUps: [],
    status: "waiting",
    reason: "ended on a question or offer that got no answer",
    evidence: "Two mockups are ready: harbour and lighthouse. Which theme do you want for the landing page, harbour or lighthouse?",
    judgedBy: "heuristic",
    ...over,
  };
}

function entry(hours: number, role: TimelineEntry["role"], text: string, sessionId = "s1", extra: Partial<TimelineEntry> = {}): TimelineEntry {
  return { ts: iso(hours), role, text, sessionId, agent: "claude-code", subagent: false, ...extra };
}

/** Filler so that distinctive words stand out against ordinary ones. */
const FILLER: TimelineEntry[] = Array.from({ length: 40 }, (_, i) =>
  entry(-10 - i, "assistant", `Ran the tests again and the build passes. Updated the notes for item ${i}.`),
);

describe("topic", () => {
  it("finds issue, PR, board and file references", () => {
    const refs = extractRefs(
      "See https://github.com/acme/widgets/pull/412 and acme/widgets#77, plus #1290 on the board as t-ab12cd, notes in docs/plan-b.md",
    );
    expect(refs).toEqual(expect.arrayContaining(["acme/widgets#412", "acme/widgets#77", "#1290", "t-ab12cd", "plan-b.md"]));
  });

  it("keeps distinctive words and drops common ones", () => {
    const corpus = buildCorpus(FILLER.map((e) => e.text));
    const topic = topicOf("Which theme do you want for the lighthouse landing page? The tests pass.", corpus);
    expect(topic.words).toContain("lighthouse");
    expect(topic.words).not.toContain("tests");
    expect(topic.words).not.toContain("which");
  });

  it("matches on a shared reference or on several distinctive words", () => {
    const corpus = buildCorpus(FILLER.map((e) => e.text));
    const topic = topicOf("Comment on #1290 about the lighthouse harbour mockups", corpus);
    expect(topicMatch(topic, tokenize("Posted the comment on #1290."))).not.toBeNull();
    expect(topicMatch(topic, tokenize("Lighthouse and harbour mockups are both live."))).not.toBeNull();
    expect(topicMatch(topic, tokenize("Ran the tests again."))).toBeNull();
  });
});

describe("classifyItem: promises, not offers", () => {
  it("ranks a promise to a third party", () => {
    const c = classifyItem(ask({ evidence: "Drafted the reply. I'll ask the maintainers on #1290 whether they want a follow-up PR." }));
    expect(c).toBe("third-party-promise");
  });

  it("treats a follow-up PR as a promise to a third party", () => {
    expect(classifyItem(ask({ evidence: "Merged the fix. The docs change goes in a follow-up PR for upstream." }))).toBe("third-party-promise");
  });

  it("treats 'I will report back' as a commitment", () => {
    const c = classifyItem(ask({ status: "open", evidence: "The benchmark agent is still running. I'll pass on the results when it finishes." }));
    expect(c).toBe("commitment");
  });

  it("treats a question that work waits on as a blocking decision", () => {
    expect(classifyItem(ask())).toBe("blocking-decision");
    expect(classifyItem(ask({ evidence: "The draft is saved. Should I publish it on the mirror as well, or stop at the draft?" }))).toBe("blocking-decision");
  });

  it("treats 'want me to' as an offer", () => {
    expect(classifyItem(ask({ evidence: "The new key is staged. Want me to revoke the old one now?" }))).toBe("offer");
    expect(classifyItem(ask({ evidence: "All set. Shall I go ahead?" }))).toBe("offer");
  });

  it("treats the agent's own wording suggestions as offers", () => {
    const evidence = 'A plainer version: "the models run on your laptop". Use it, or reword?';
    expect(classifyItem(ask({ evidence }))).toBe("offer");
    expect(classifyItem(ask({ evidence: 'Paragraph 3: "the labs": keep it, or change it to "the companies"?' }))).toBe("offer");
  });

  it("gives a plain completion report no class", () => {
    expect(classifyItem(ask({ status: "done", evidence: "Added the endpoint with a test. All green." }))).toBe("none");
  });
});

describe("findChatClosure: read to the end", () => {
  it("closes a decision she answered later in the same session", () => {
    const a = ask();
    const timeline = [
      ...FILLER,
      entry(0.1, "assistant", a.evidence),
      entry(0.2, "her", "Unrelated: can you check the footer link?"),
      entry(0.3, "assistant", "Footer link fixed."),
      entry(2, "her", "Let's go with lighthouse for the landing page."),
    ];
    const c = findChatClosure(a, timeline);
    expect(c).toMatchObject({ source: "same-session" });
    expect(c?.evidence).toMatch(/lighthouse/);
  });

  it("stays open when nothing later touches the topic", () => {
    const a = ask();
    const timeline = [...FILLER, entry(0.1, "assistant", a.evidence), entry(0.2, "her", "Can you check the footer link?"), entry(0.3, "assistant", "Footer link fixed.")];
    expect(findChatClosure(a, timeline)).toBeUndefined();
  });

  it("closes a commitment reported in a later session of the same project", () => {
    const a = ask({
      status: "open",
      text: "Run the quantization benchmark on the spare box",
      evidence: "The quantization benchmark is still running on the spare box. I'll pass on the numbers when it finishes.",
    });
    const timeline = [
      ...FILLER,
      entry(0.1, "assistant", a.evidence),
      entry(20, "assistant", "The quantization benchmark on the spare box finished: 4-bit keeps 97% of the score.", "s2"),
    ];
    expect(findChatClosure(a, timeline)).toMatchObject({ source: "later-session", sessionId: "s2" });
  });

  it("closes a commitment reported by another agent", () => {
    const a = ask({
      status: "open",
      text: "Run the quantization benchmark on the spare box",
      evidence: "The quantization benchmark is still running on the spare box. I'll pass on the numbers when it finishes.",
    });
    const timeline = [
      ...FILLER,
      entry(0.1, "assistant", a.evidence),
      entry(3, "assistant", "Quantization benchmark done on the spare box: numbers in results.md.", "s1/agent-9", { subagent: true }),
    ];
    expect(findChatClosure(a, timeline)).toMatchObject({ source: "other-agent" });
  });

  it("does not close on topic words scattered across a long report", () => {
    const a = ask({
      status: "open",
      text: "Run the quantization benchmark on the spare box",
      evidence: "The quantization benchmark is still running on the spare box. I'll pass on the numbers when it finishes.",
    });
    const report = [
      "Here is the weekly summary.",
      "The quantization notes moved to the wiki.",
      "Nothing else changed in the docs.",
      "A spare cable was ordered for the office.",
      "The benchmark page got a new header and was published.",
    ].join(" ");
    const timeline = [...FILLER, entry(0.1, "assistant", a.evidence), entry(5, "assistant", report, "s2")];
    expect(findChatClosure(a, timeline)).toBeUndefined();
  });

  it("does not take a repeat of the promise as its completion", () => {
    const a = ask({
      status: "open",
      text: "Run the quantization benchmark on the spare box",
      evidence: "The quantization benchmark is still running on the spare box. I'll pass on the numbers when it finishes.",
    });
    const timeline = [
      ...FILLER,
      entry(0.1, "assistant", a.evidence),
      entry(1, "assistant", "The quantization benchmark on the spare box is still running. I'll report when it finishes."),
    ];
    expect(findChatClosure(a, timeline)).toBeUndefined();
  });
});

describe("world checks", () => {
  function fakeExec(responses: Record<string, string | null>): { exec: Exec; calls: string[][] } {
    const calls: string[][] = [];
    const exec: Exec = (cmd, args) => {
      calls.push([cmd, ...args]);
      const key = [cmd, ...args].join(" ");
      for (const [pattern, out] of Object.entries(responses)) {
        if (key.includes(pattern)) return out === null ? { ok: false, stdout: "" } : { ok: true, stdout: out };
      }
      return { ok: false, stdout: "" };
    };
    return { exec, calls };
  }

  it("finds the GitHub items, files and board threads an ask names", () => {
    const a = ask({ text: "Post the summary on acme/widgets#77 and note it in t-ab12cd", evidence: "I'll post it on acme/widgets#77. Saved the draft to notes/summary.md." });
    const art = worldArtifacts(a);
    expect(art.github).toEqual([{ repo: "acme/widgets", number: 77 }]);
    expect(art.board).toEqual(["t-ab12cd"]);
    expect(art.files).toContain("notes/summary.md");
  });

  it("closes on a comment of hers on the named issue after the ask (gh, read-only)", () => {
    const a = ask({ text: "Post the summary on acme/widgets#77", evidence: "I'll post it on acme/widgets#77 once you OK it." });
    const { exec, calls } = fakeExec({
      "api user": JSON.stringify({ login: "sam" }),
      "repos/acme/widgets/issues/77/comments": JSON.stringify([{ user: { login: "sam" }, created_at: iso(5), html_url: "https://github.com/acme/widgets/issues/77#c1" }]),
      "repos/acme/widgets/issues/77": JSON.stringify({ state: "open", closed_at: null }),
    });
    const r = runWorldChecks(a, { exec, github: true, git: false, files: false });
    expect(r.closure).toMatchObject({ source: "gh" });
    expect(r.closure?.evidence).toMatch(/comment by sam/);
    expect(calls.every((c) => c[0] !== "gh" || c[1] === "api")).toBe(true);
    expect(calls.some((c) => c.includes("-X") || c.includes("--method"))).toBe(false);
  });

  it("closes on a merged PR, and records the check either way", () => {
    const a = ask({ text: "Merge acme/widgets#412 when CI is green", evidence: "CI is still running on acme/widgets#412. I'll merge it when it goes green." });
    const merged = fakeExec({
      "api user": JSON.stringify({ login: "sam" }),
      "repos/acme/widgets/issues/412/comments": "[]",
      "repos/acme/widgets/issues/412": JSON.stringify({ state: "closed", closed_at: iso(3), pull_request: { merged_at: iso(3) } }),
    });
    expect(runWorldChecks(a, { exec: merged.exec, github: true, git: false, files: false }).closure?.evidence).toMatch(/merged/);

    const open = fakeExec({
      "api user": JSON.stringify({ login: "sam" }),
      "repos/acme/widgets/issues/412/comments": "[]",
      "repos/acme/widgets/issues/412": JSON.stringify({ state: "open", closed_at: null, pull_request: { merged_at: null } }),
    });
    const r = runWorldChecks(a, { exec: open.exec, github: true, git: false, files: false });
    expect(r.closure).toBeUndefined();
    expect(r.checks).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "gh", target: "acme/widgets#412", result: "open" })]));
  });

  it("does not mistake free text like Windows/Linux for a repo", () => {
    const art = worldArtifacts(ask({ text: "Test it on Windows/Linux, see #250 on GitHub", evidence: "Ran it on Windows/Linux." }));
    expect(art.github).toEqual([]);
  });

  it("skips GitHub when gh is missing", () => {
    const a = ask({ text: "Post the summary on acme/widgets#77", evidence: "I'll post it on acme/widgets#77." });
    const r = runWorldChecks(a, { exec: () => ({ ok: false, stdout: "", missing: true }), github: true, git: false, files: false });
    expect(r.closure).toBeUndefined();
    expect(r.checks[0]).toMatchObject({ kind: "gh", result: "skipped" });
  });

  it("closes on a later commit that touches a file the ask names", () => {
    const a = ask({ cwd: "/repo", text: "Fix the typo in docs/plan-b.md", evidence: "I'll fix docs/plan-b.md after lunch." });
    const log = `\u001ecafe1234\u001f${iso(4)}\u001fdocs: fix typo in plan B\n\ndocs/plan-b.md\n`;
    const { exec } = fakeExec({ "rev-parse": "/repo\n", "log": log });
    const r = runWorldChecks(a, { exec, github: false, git: true, files: false });
    expect(r.closure).toMatchObject({ source: "git" });
    expect(r.closure?.evidence).toMatch(/cafe123/);
  });

  it("closes when a board thread it names is done, and skips when there is no board", () => {
    const a = ask({ text: "Track the reach test", evidence: "Noted on t-ab12cd. I'll report on it on Friday." });
    const done = fakeExec({ "board show t-ab12cd": "              id: t-ab12cd\n          status: done\n   closed_reason: shipped\n" });
    const r = runWorldChecks(a, { exec: done.exec, github: false, git: false, files: false, board: { dir: "/repo" } });
    expect(r.closure).toMatchObject({ source: "board" });

    const none = runWorldChecks(a, { exec: done.exec, github: false, git: false, files: false });
    expect(none.checks.some((c) => c.kind === "board")).toBe(false);
  });
});

describe("refineAsks: precision first", () => {
  const until = new Date(iso(24 * 5));

  it("lets an unanswered offer expire as dropped quietly after 3 days, and never lists offers", () => {
    const old = ask({ id: "old-offer", timestamp: iso(0), evidence: "Done. Want me to also tag the release?" });
    const fresh = ask({ id: "new-offer", timestamp: iso(24 * 4.5), evidence: "Done. Want me to also tag the release?" });
    const r = refineAsks([old, fresh], [], { until, world: false });
    const byId = new Map(r.asks.map((a) => [a.id, a]));
    expect(byId.get("old-offer")).toMatchObject({ status: "dropped", class: "offer", windowStatus: "waiting" });
    expect(byId.get("old-offer")?.reason).toMatch(/dropped quietly/);
    expect(byId.get("new-offer")).toMatchObject({ status: "waiting", class: "offer", looseEnd: false });
    expect(r.looseEnds).toEqual([]);
  });

  it("needs two signals: open by the rules, and no closure found", () => {
    const answered = ask({ id: "answered" });
    const unanswered = ask({ id: "unanswered", text: "Pick a colour for the brochure", evidence: "Which brochure colour do you want, teal or ochre?" });
    const timeline = [...FILLER, entry(5, "her", "Lighthouse it is for the landing page.")];
    const r = refineAsks([answered, unanswered], timeline, { until, world: false });
    const byId = new Map(r.asks.map((a) => [a.id, a]));
    expect(byId.get("answered")).toMatchObject({ status: "done", windowStatus: "waiting", looseEnd: false });
    expect(byId.get("answered")?.closure?.source).toBe("same-session");
    expect(r.looseEnds.map((a) => a.id)).toEqual(["unanswered"]);
  });

  it("ranks by class, third-party promises first, and caps the default list at 10", () => {
    const decisions = Array.from({ length: 11 }, (_, i) =>
      ask({ id: `d${i}`, timestamp: iso(i), text: `Question ${i}`, evidence: `Which option for widget ${i}${"abcdefghijkl"[i]}x do you want, red or blue?` }),
    );
    const promise = ask({ id: "p", timestamp: iso(50), status: "open", evidence: "I'll ask the maintainers on #1290 about a follow-up PR." });
    const commit = ask({ id: "c", timestamp: iso(40), status: "open", evidence: "The export job is still running. I'll send you the file when it's ready." });
    const r = refineAsks([...decisions, promise, commit], [], { until, world: false });
    expect(r.looseEnds).toHaveLength(10);
    expect(r.looseEndsTotal).toBe(13);
    expect(r.looseEnds[0].id).toBe("p");
    expect(r.looseEnds[1].id).toBe("c");
    expect(r.looseEnds.map((a) => a.rank)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);

    const all = refineAsks([...decisions, promise, commit], [], { until, world: false, cap: null });
    expect(all.looseEnds).toHaveLength(13);
  });

  it("leaves agent-to-agent asks and dismissed items off the list", () => {
    const agentAsk = ask({ id: "agent", asker: "agent", status: "open", evidence: "Still running. I'll report when it finishes." });
    const dismissed = ask({ id: "abcdef12-3456-7890-abcd-ef1234567890", text: "Pick a colour", evidence: "Which colour, teal or ochre?" });
    const r = refineAsks([agentAsk, dismissed], [], {
      until,
      world: false,
      dismissals: [{ id: "abcdef12", at: iso(30), label: "resolved" }],
    });
    expect(r.looseEnds).toEqual([]);
    expect(r.asks.find((a) => a.id === dismissed.id)?.dismissed).toMatchObject({ label: "resolved" });
  });
});

describe("confirmLooseEnds: a second look at what came after", () => {
  const candidates = () => [
    ask({ id: "x1", looseEnd: true, class: "blocking-decision", evidenceAt: iso(0.1) }),
    ask({
      id: "x2",
      looseEnd: true,
      class: "commitment",
      status: "open",
      text: "Export the yearly report",
      evidence: "The export is still running. I'll send it when it's ready.",
      evidenceAt: iso(0.1),
    }),
  ];
  const timeline = [
    entry(0.2, "her", "ok, I picked one on paper. Moving on to the invoices"),
    entry(0.3, "assistant", "Invoices sorted."),
    entry(0.2, "her", "Something in another session", "s9"),
  ];

  it("closes what Haiku finds settled, keeps what it finds open, and shows it what came after", async () => {
    const asks = candidates();
    let prompt = "";
    const r = await confirmLooseEnds(asks, timeline, {
      invoke: async (p) => {
        prompt = p;
        return "0|closed|she picked one on paper\n1|open|no export was ever sent";
      },
    });
    expect(prompt).toContain("picked one on paper");
    expect(prompt).not.toContain("Something in another session");
    expect(prompt).toMatch(/DATA/);
    expect(r.judged).toBe(2);
    expect(asks[0]).toMatchObject({ looseEnd: false, status: "done", judgedBy: "haiku" });
    expect(asks[0].closure).toMatchObject({ source: "judge" });
    expect(asks[1]).toMatchObject({ looseEnd: true, status: "open", judgedBy: "haiku" });
    expect(rankLooseEnds(asks, 10).looseEnds.map((a) => a.id)).toEqual(["x2"]);
  });

  it("drops what Haiku calls noise, without calling it done", async () => {
    const asks = candidates();
    await confirmLooseEnds(asks, timeline, { invoke: async () => "0|noise|a quiz question from the agent" });
    expect(asks[0]).toMatchObject({ looseEnd: false, status: "waiting" });
    expect(asks[0].reason).toMatch(/quiz/);
  });

  it("keeps the rule-based list when Haiku is not reachable", async () => {
    const asks = candidates();
    const r = await confirmLooseEnds(asks, timeline, { invoke: async () => null });
    expect(r.judged).toBe(0);
    expect(asks.every((a) => a.looseEnd && a.judgedBy === "heuristic")).toBe(true);
  });

  it("never sends secrets to the model", async () => {
    const token = "hf_" + "Xy8".repeat(12);
    const asks = [ask({ id: "x3", looseEnd: true, class: "blocking-decision", text: `log in with ${token}`, evidenceAt: iso(0.1) })];
    let sent = "";
    await confirmLooseEnds(asks, [entry(0.2, "her", `here it is again ${token}`)], { invoke: async (p) => ((sent = p), null) });
    expect(sent).not.toContain(token);
  });
});
