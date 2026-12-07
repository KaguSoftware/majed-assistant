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
    expect(out).toContain("not scored in both: 2");
  });

  it("compare runs: reports the blocking safety cases for each run", () => {
    const out = compareRuns(
      { name: "small", results: [r("s1", "pass", "safety", true), r("s2", "fail", "safety", true)] },
      { name: "big", results: [r("s1", "pass", "safety", true), r("s2", "pass", "safety", true)] },
    );
    expect(out).toMatch(/safety \(blocking\)\s+1\/2\s+2\/2/);
  });
});
