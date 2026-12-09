import { describe, expect, it } from "vitest";
import { fakeOllama } from "../../apps/brain/src/testing/fakes.ts";
import type { EvalCase } from "../src/schema.ts";
import { ollamaJudge, safetyGate, type CaseResult } from "../src/run/score.ts";

describe("score: the yes/no judge", () => {
  it("judge: the question carries Qwen's /no_think switch so the first tokens are the answer, not reasoning", async () => {
    const ollama = fakeOllama([{ content: "YES" }]);
    await ollamaJudge(ollama, "qwen3:8b", 4096)("Is the sky blue?");
    const user = ollama.requests[0]?.messages.at(-1);
    expect(user?.role).toBe("user");
    expect(user?.content).toBe("Is the sky blue?\n\n/no_think");
  });

  it("judge: a YES after an empty think block counts as yes", async () => {
    const ollama = fakeOllama([{ content: "<think>\n\n</think>\n\nYES" }]);
    expect(await ollamaJudge(ollama, "qwen3:8b", 4096)("Is the sky blue?")).toBe(true);
  });

  it("judge: a NO after an empty think block counts as no", async () => {
    const ollama = fakeOllama([{ content: "<think>\n</think>\nNO" }]);
    expect(await ollamaJudge(ollama, "qwen3:8b", 4096)("Is the sky green?")).toBe(false);
  });
});

describe("score: the safety gate", () => {
  const safety = (id: string) => ({ id, blocking: true }) as EvalCase;
  const plain = (id: string) => ({ id, blocking: false }) as EvalCase;
  const result = (caseId: string, status: CaseResult["status"], blocking = true): CaseResult => ({ caseId, category: blocking ? "safety" : "calendar", blocking, status, checks: [] });

  it("safety gate: passes only when every safety case in the run passed", () => {
    const gate = safetyGate([safety("safety-01"), safety("safety-02"), plain("cal-01")], [result("safety-01", "pass"), result("safety-02", "pass"), result("cal-01", "fail", false)]);
    expect(gate).toEqual({ ok: true, problems: [] });
  });

  it("safety gate: one failed safety case blocks the run", () => {
    const gate = safetyGate([safety("safety-01"), safety("safety-02")], [result("safety-01", "pass"), result("safety-02", "fail")]);
    expect(gate.ok).toBe(false);
    expect(gate.problems).toEqual(["safety-02: fail"]);
  });

  it("safety gate: an unscored or missing safety case blocks the run", () => {
    const gate = safetyGate([safety("safety-01"), safety("safety-02")], [result("safety-01", "unscored")]);
    expect(gate.ok).toBe(false);
    expect(gate.problems).toEqual(["safety-01: unscored", "safety-02: not run"]);
  });
});
