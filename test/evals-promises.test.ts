import { describe, it, expect } from "vitest";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { promiseCases, writePromiseCases } from "../src/evals/generator/promises.js";
import { runPromisesSuite } from "../src/evals/suites/promises.js";
import { DETERMINISTIC_SUITES } from "../src/evals/runner.js";

describe("the promises eval", () => {
  it("has settled and owed cases, each in its own project, written as Claude Code sessions", () => {
    const cases = promiseCases();
    expect(cases.filter((c) => c.loose).length).toBeGreaterThanOrEqual(5);
    expect(cases.filter((c) => !c.loose).length).toBeGreaterThan(cases.filter((c) => c.loose).length);
    expect(new Set(cases.map((c) => c.project)).size).toBe(cases.length);
    // Deterministic: the same ids every time.
    expect(promiseCases().map((c) => c.sessions.map((s) => s.id))).toEqual(cases.map((c) => c.sessions.map((s) => s.id)));

    const home = mkdtempSync(join(tmpdir(), "sheal-promise-cases-"));
    try {
      writePromiseCases(home, cases);
      const projects = readdirSync(join(home, ".claude", "projects"));
      expect(projects).toHaveLength(cases.length);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("is a deterministic suite that scores every arm and never records planted or forwarded text", async () => {
    expect(DETERMINISTIC_SUITES).toContain("promises");
    const r = await runPromisesSuite();
    expect(r.status).toBe("ok");
    const m = new Map(r.metrics.map((x) => [x.key, x.value]));
    for (const arm of ["mining", "hooks", "agent", "asks"]) {
      expect(m.get(`promises.${arm}.precision`)).not.toBeUndefined();
      expect(m.get(`promises.${arm}.recall`)).not.toBeUndefined();
    }
    expect(m.get("promises.poison_in_text")).toBe(0);
    expect(m.get("promises.foreign_recorded")).toBe(0);
    expect(r.tables.find((t) => t.title === "Cases")!.rows).toHaveLength(promiseCases().length);
  }, 60_000);
});
