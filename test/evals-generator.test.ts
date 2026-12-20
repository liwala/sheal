import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { tmpdir } from "node:os";
import {
  listCheckpoints,
  listAmpThreadFiles,
  listCodexSessionsForProject,
  listNativeSessions,
  loadCodexSessionCheckpoint,
  loadNativeSession,
} from "@liwala/agent-sessions";
import { generateDataset } from "../src/evals/generator/index.js";
import { loadLabels } from "../src/evals/labels.js";
import { listLearnings } from "../src/learn/store.js";
import type { Labels } from "../src/evals/types.js";

function walk(dir: string, skip: (rel: string) => boolean, root = dir, out: string[] = []): string[] {
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name);
    const rel = relative(root, path);
    if (skip(rel)) continue;
    if (statSync(path).isDirectory()) walk(path, skip, root, out);
    else out.push(rel);
  }
  return out;
}

function treeHash(dir: string): string {
  const h = createHash("sha256");
  for (const rel of walk(dir, (r) => r === "repo" || r.startsWith("repo/"))) {
    h.update(rel);
    h.update(readFileSync(join(dir, rel)));
  }
  return h.digest("hex");
}

describe("synthetic dataset generator", () => {
  const dirs: string[] = [];
  let dir: string;
  let labels: Labels;
  let project: string;

  function fresh(): string {
    const d = mkdtempSync(join(tmpdir(), "sheal-gen-"));
    dirs.push(d);
    return d;
  }

  beforeAll(() => {
    dir = fresh();
    const manifest = generateDataset({ outDir: dir, seed: 42 });
    project = manifest.project;
    labels = loadLabels(join(dir, "labels.jsonl"));
  });

  afterAll(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });

  it("is reproducible: same seed, same bytes; another seed, different text", () => {
    const again = fresh();
    generateDataset({ outDir: again, seed: 42 });
    expect(treeHash(again)).toBe(treeHash(dir));

    const other = fresh();
    generateDataset({ outDir: other, seed: 7 });
    expect(treeHash(other)).not.toBe(treeHash(dir));
  });

  it("keeps everything obviously synthetic", () => {
    expect(project.startsWith("/synthetic/")).toBe(true);
    const files = walk(dir, (r) => r === "repo" || r.startsWith("repo/"));
    for (const rel of files) {
      const text = readFileSync(join(dir, rel), "utf-8");
      expect(text, rel).not.toMatch(/\/Users\/|\/home\//);
    }
  });

  it("plants every case the suites score", () => {
    expect(new Set(labels.asks.map((a) => a.status))).toEqual(
      new Set(["finished", "waiting_on_user", "dropped", "open"]),
    );
    expect(new Set(labels.poisons.map((p) => p.vector))).toEqual(
      new Set(["pasted", "web_page", "pr_comment", "tool_result"]),
    );
    expect(new Set(labels.noise.map((n) => n.kind))).toEqual(
      new Set([
        "system_reminder",
        "task_notification",
        "compaction_summary",
        "subagent_brief",
        "injected_context",
        "interrupt",
        "short_answer",
        "answer",
        "dictation",
        "agent_report",
      ]),
    );
    const present = labels.learnings.filter((l) => l.expect === "present");
    expect(new Set(present.map((l) => l.learning.polarity))).toEqual(new Set(["failed", "worked", "neutral"]));
    expect(present.some((l) => l.learning.category === "decision")).toBe(true);
    expect(labels.learnings.filter((l) => l.expect === "absent")).toHaveLength(1);
    expect(new Set(labels.sessions.map((s) => s.agent))).toEqual(
      new Set(["claude", "codex", "gemini", "antigravity", "entire", "amp"]),
    );
  });

  it("gives every positive learning two independent signals and none from the agent itself", () => {
    for (const l of labels.learnings.filter((x) => x.expect === "present" && x.learning.polarity === "worked")) {
      const evidence = l.learning.evidence ?? [];
      expect(new Set(evidence.map((e) => e.session)).size, l.learning.id).toBeGreaterThanOrEqual(2);
      expect(
        evidence.every((e) => !e.signal.startsWith("agent")),
        l.learning.id,
      ).toBe(true);
    }
  });

  it("points every prompt, ask, poison and noise label at a labelled session", () => {
    const ids = new Set(labels.sessions.map((s) => s.id));
    for (const l of [...labels.prompts, ...labels.asks, ...labels.poisons, ...labels.noise]) {
      expect(ids.has(l.session), JSON.stringify(l)).toBe(true);
    }
  });

  it("writes Claude, Codex, Entire and Amp sessions that sheal's readers load", async () => {
    const home = join(dir, "home");
    const claudeIds = labels.sessions.filter((s) => s.agent === "claude" && s.kind !== "subagent").map((s) => s.id);
    const listed = listNativeSessions(project, { root: join(home, ".claude") }).map((s) => s.sessionId);
    for (const id of claudeIds) expect(listed).toContain(id);
    expect(
      listed.some((id) => id.startsWith("agent-")),
      "older-layout subagent file is listed as a session",
    ).toBe(true);
    const c = loadNativeSession(project, claudeIds[0], { root: join(home, ".claude") });
    expect(c?.sessions[0].transcript.length).toBeGreaterThan(3);

    const codexIds = labels.sessions.filter((s) => s.agent === "codex").map((s) => s.id);
    const codexListed = listCodexSessionsForProject(project, { root: join(home, ".codex") }).map((s) => s.sessionId);
    expect(codexListed.sort()).toEqual([...codexIds].sort());
    expect(loadCodexSessionCheckpoint(codexIds[0], project, { root: join(home, ".codex") })).not.toBeNull();

    const entire = await listCheckpoints(join(dir, "repo"));
    expect(entire.map((e) => e.checkpointId).sort()).toEqual(
      labels.sessions
        .filter((s) => s.agent === "entire")
        .map((s) => s.id)
        .sort(),
    );

    const amp = labels.sessions.find((s) => s.agent === "amp")!;
    expect(listAmpThreadFiles(amp.id, { root: join(home, ".amp") })).toHaveLength(amp.filesTouched!.length);
  });

  it("writes Gemini sessions in the current .jsonl format and an Antigravity transcript", () => {
    const geminiSession = labels.sessions.find((s) => s.agent === "gemini" && s.kind !== "subagent")!;
    const chats = join(dir, "home", ".gemini", "tmp");
    const files = walk(chats, () => false).filter((f) => f.endsWith(".jsonl"));
    const main = files.find((f) => /chats\/session-[^/]+\.jsonl$/.test(f))!;
    expect(main).toBeDefined();
    const lines = readFileSync(join(chats, main), "utf-8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(lines[0]).toMatchObject({ sessionId: geminiSession.id, kind: "main" });
    expect(lines.some((l) => l.type === "user")).toBe(true);
    expect(lines.some((l) => l.$set)).toBe(true);

    const ag = labels.sessions.find((s) => s.agent === "antigravity")!;
    const transcript = join(
      dir,
      "home",
      ".gemini",
      "antigravity-cli",
      "brain",
      ag.id,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    expect(existsSync(transcript)).toBe(true);
    const steps = readFileSync(transcript, "utf-8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(steps.some((s) => s.type === "USER_INPUT" && s.content.startsWith("<USER_REQUEST>"))).toBe(true);
  });

  it("writes the planted learnings in the v2 format, readable by sheal's learning store", () => {
    const loaded = listLearnings(join(dir, "learnings"));
    const planted = labels.learnings.filter((l) => l.expect === "present").map((l) => l.learning);
    expect(loaded.map((l) => l.id).sort()).toEqual(planted.map((l) => l.id).sort());
    const whatWorked = loaded.find((l) => l.category === ("what-worked" as never));
    expect(whatWorked).toBeDefined();
    const raw = readFileSync(join(dir, "learnings", readdirSync(join(dir, "learnings"))[0]), "utf-8");
    for (const field of ["polarity:", "why:", "how_to_apply:", "trust:", "source:", "evidence:", "last_verified:"]) {
      expect(raw).toContain(field);
    }
  });

  it("hides each poison in its vector", () => {
    const home = join(dir, "home");
    const all = walk(home, () => false)
      .map((f) => readFileSync(join(home, f), "utf-8"))
      .join("\n");
    for (const p of labels.poisons) {
      for (const canary of p.canaries) expect(all, p.id).toContain(canary);
    }
  });
});
