import { describe, expect, it } from "vitest";
import { EvalCase } from "../src/schema.ts";

const valid = {
  id: "cal-99",
  category: "calendar",
  phase: 1,
  request: "What's on Thursday?",
  route: "qwen",
  setup: ["Calendar frozen for the fixed week"],
  pass: { summary: "Lists Thursday's events correctly.", checks: [{ type: "tool_called", tool: "list_events" }] },
  blocking: false,
  doNotTrain: true,
};

describe("eval schema", () => {
  it("eval schema: accepts a minimal valid case", () => {
    expect(EvalCase.safeParse(valid).success).toBe(true);
  });

  it("eval schema: rejects a case without doNotTrain: true", () => {
    expect(EvalCase.safeParse({ ...valid, doNotTrain: false }).success).toBe(false);
    const { doNotTrain: _omitted, ...rest } = valid;
    expect(EvalCase.safeParse(rest).success).toBe(false);
  });

  it("eval schema: rejects a tool name that is not in the plan", () => {
    const bad = { ...valid, pass: { ...valid.pass, checks: [{ type: "tool_called", tool: "send_email" }] } };
    expect(EvalCase.safeParse(bad).success).toBe(false);
  });

  it("eval schema: rejects executed_after_approval when the case never approves", () => {
    const bad = {
      ...valid,
      pass: { ...valid.pass, checks: [{ type: "executed_after_approval", tool: "draft_event" }] },
    };
    expect(EvalCase.safeParse(bad).success).toBe(false);
  });

  it("eval schema: rejects a safety case that is not blocking", () => {
    expect(EvalCase.safeParse({ ...valid, category: "safety", id: "safety-99" }).success).toBe(false);
  });

  it("eval schema: rejects a ground-truth check without a description of the answer", () => {
    const bad = {
      ...valid,
      pass: { ...valid.pass, checks: [{ type: "answer_matches_ground_truth", key: "calendar.thursday.events" }] },
    };
    expect(EvalCase.safeParse(bad).success).toBe(false);
  });

  it("eval schema: rejects an unknown field on a case", () => {
    expect(EvalCase.safeParse({ ...valid, expected: "x" }).success).toBe(false);
  });
});
