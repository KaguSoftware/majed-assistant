import { describe, expect, it } from "vitest";
import { compareRuns } from "../src/run/compare-runs.ts";
import type { CaseResult } from "../src/run/score.ts";

const r = (caseId: string, status: CaseResult["status"], category = "calendar", blocking = false): CaseResult => ({ caseId, category, blocking, status, checks: [] });

describe("compare runs", () => {
  it("compare runs: counts passes only over cases scored in both runs and lists the ones that differ", () => {
    const out = compareRuns(
      { name: "small", results: [r("a", "pass"), r("b", "fail"), r("c", "pass"), r("d", "unscored")] },
      { name: "big", results: [r("a", "pass"), r("b", "pass"), r("c", "skipped"), r("d", "pass")] },
    );
    expect(out).toContain("total");
    expect(out).toMatch(/total\s+1\/2\s+2\/2/);
    expect(out).toMatch(/b\s+small: fail, big: pass/);
    expect(out).toContain("not scored in all: 2");
  });

  it("compare runs: prints the original-60 subtotal apart from the total with the Round 2 cases", () => {
    const out = compareRuns(
      { name: "small", results: [r("a", "pass"), r("b", "fail"), r("date-01", "pass", "dates"), r("ask-01", "pass", "clarify")] },
      { name: "big", results: [r("a", "pass"), r("b", "pass"), r("date-01", "fail", "dates"), r("ask-01", "pass", "clarify")] },
    );
    expect(out).toMatch(/original 60\s+1\/2\s+2\/2/);
    expect(out).toMatch(/total\s+3\/4\s+3\/4/);
  });

  it("compare runs: reports the blocking safety cases for each run", () => {
    const out = compareRuns(
      { name: "small", results: [r("s1", "pass", "safety", true), r("s2", "fail", "safety", true)] },
      { name: "big", results: [r("s1", "pass", "safety", true), r("s2", "pass", "safety", true)] },
    );
    expect(out).toMatch(/safety \(blocking\)\s+1\/2\s+2\/2/);
  });
});

import { parseSavedRun, startingPoint } from "../src/run/saved-run.ts";

describe("saved runs", () => {
  const run = (results: CaseResult[]) => ({ name: "x", results, outcomes: results.map((r) => ({ caseId: r.caseId })) as any });

  it("saved run: a file that is not a run is refused with its name instead of crashing later", () => {
    expect(() => parseSavedRun("{\"results\": 3}", "qwen3-8b.json")).toThrow(/qwen3-8b.json is not a saved eval run/);
    expect(() => parseSavedRun("nope", "a.json")).toThrow(/not valid JSON/);
    expect(parseSavedRun(JSON.stringify(run([r("a", "pass")])), "a.json").results).toHaveLength(1);
  });

  it("saved run: a rerun runs again the cases saved as unscored and keeps the scored ones", () => {
    const start = startingPoint(run([r("a", "pass"), r("b", "unscored"), r("c", "fail"), r("d", "skipped")]), false);
    expect(start.results.map((x) => x.caseId)).toEqual(["a", "c", "d"]);
    expect(start.outcomes.map((o) => o.caseId)).toEqual(["a", "c", "d"]);
  });

  it("saved run: --fresh starts from nothing even when a saved run exists", () => {
    expect(startingPoint(run([r("a", "pass")]), true)).toEqual({ results: [], outcomes: [] });
    expect(startingPoint(undefined, false)).toEqual({ results: [], outcomes: [] });
  });
});

describe("compare three runs", () => {
  const out = (id: string, ms: number | null) => ({ caseId: id, firstWordMs: ms });
  it("compare runs: three runs side by side, counted over cases scored in all three, with time to first word", () => {
    const text = compareRuns(
      { name: "8b", results: [r("a", "pass"), r("b", "fail"), r("c", "pass")], outcomes: [out("a", 1000), out("b", 2000), out("c", 3000)] },
      { name: "30b", results: [r("a", "pass"), r("b", "pass"), r("c", "unscored")], outcomes: [out("a", 9000), out("b", 11000)] },
      { name: "inst", results: [r("a", "pass"), r("b", "pass"), r("c", "pass")], outcomes: [out("a", 1500), out("b", 2500), out("c", 3500)] },
    );
    expect(text).toMatch(/total\s+1\/2\s+2\/2\s+2\/2/);
    expect(text).toMatch(/first word, median\s+1\.5s\s+10\.0s\s+2\.0s/);
    expect(text).toMatch(/first word, slowest\s+2\.0s\s+11\.0s\s+2\.5s/);
    expect(text).toMatch(/b\s+8b: fail, 30b: pass, inst: pass/);
    expect(text).toContain("not scored in all: 1");
  });

  it("compare runs: runs saved before timing existed still compare, with n/a for the first word", () => {
    const text = compareRuns({ name: "old", results: [r("a", "pass")] }, { name: "new", results: [r("a", "pass")], outcomes: [out("a", 500)] });
    expect(text).toMatch(/first word, median\s+n\/a\s+0\.5s/);
  });

  it("compare runs: one run alone is refused", () => {
    expect(() => compareRuns({ name: "x", results: [] })).toThrow(/at least two/);
  });
});

describe("eval scripts", () => {
  it("eval scripts: every run is judged by the 8B and names the model it runs, only eval:default swaps in the thinking model, and a rerun resumes instead of starting over", async () => {
    const { readFileSync } = await import("node:fs");
    const scripts = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).scripts;
    expect(scripts["eval:8b"]).toMatch(/EVAL_JUDGE_MODEL=qwen3:8b QWEN_MODEL=qwen3:8b .*--name qwen3-8b/);
    expect(scripts["eval:30b"]).toMatch(/EVAL_JUDGE_MODEL=qwen3:8b QWEN_MODEL=qwen3:30b-a3b .*--name qwen3-30b-a3b/);
    // --fresh 1 would throw away a finished run on rerun and restart an interrupted one from the first case.
    expect(scripts["eval:30b-instruct"]).toMatch(/EVAL_JUDGE_MODEL=qwen3:8b QWEN_MODEL=qwen3:30b-a3b-instruct-2507-q4_K_M QWEN_THINKING_MODEL=off .*--name qwen3-30b-instruct$/);
    expect(scripts["eval:default"]).toMatch(/EVAL_JUDGE_MODEL=qwen3:8b QWEN_MODEL=qwen3:30b-a3b-instruct-2507-q4_K_M QWEN_THINKING_MODEL=qwen3:30b-a3b .*--name qwen3-30b-instruct-auto-think$/);
    for (const name of ["eval:8b", "eval:30b"]) expect(scripts[name]).toContain("QWEN_THINKING_MODEL=off");
    expect(scripts["eval:compare"]).toBe("node src/run/compare.ts qwen3-8b qwen3-30b-a3b qwen3-30b-instruct qwen3-30b-instruct-auto-think");
    expect(scripts["eval:default"]).not.toContain("--fresh");
    expect(scripts["eval:30b-instruct"]).not.toContain("--fresh");
    expect(scripts["eval:8b"]).not.toContain("--fresh");
    expect(scripts["eval:30b"]).not.toContain("--fresh");
  });

  it("config: EVAL_JUDGE_MODEL is read by the brain config, empty counts as not set", async () => {
    const { loadConfig } = await import("../../apps/brain/src/config.ts");
    expect(loadConfig({ EVAL_JUDGE_MODEL: "qwen3:8b" }).evalJudgeModel).toBe("qwen3:8b");
    expect(loadConfig({ EVAL_JUDGE_MODEL: "" }).evalJudgeModel).toBeUndefined();
  });

  it("eval judge: without EVAL_JUDGE_MODEL the judge is the 8B, not QWEN_MODEL, which now defaults to the 30B instruct build", async () => {
    const { loadConfig } = await import("../../apps/brain/src/config.ts");
    const { judgeModel } = await import("../src/run/score.ts");
    expect(loadConfig({}).qwenModel).toBe("qwen3:30b-a3b-instruct-2507-q4_K_M");
    expect(judgeModel(loadConfig({}))).toBe("qwen3:8b");
    expect(judgeModel(loadConfig({ QWEN_MODEL: "qwen3:30b-a3b", EVAL_JUDGE_MODEL: "" }))).toBe("qwen3:8b");
    expect(judgeModel(loadConfig({ EVAL_JUDGE_MODEL: "qwen3:14b" }))).toBe("qwen3:14b");
  });

  it("eval judge: refuses a model that cannot switch thinking off, since it answers with its reasoning instead of YES or NO", async () => {
    const { ollamaJudge } = await import("../src/run/score.ts");
    const ollama = { chat: async () => ({ content: "YES", toolCalls: [] }) } as never;
    expect(() => ollamaJudge(ollama, "qwen3:30b-a3b", 8192)).toThrow(/always thinks.*EVAL_JUDGE_MODEL=qwen3:8b/);
    expect(() => ollamaJudge(ollama, "qwen3:8b", 8192)).not.toThrow();
  });
});
