import { describe, expect, it } from "vitest";
import { countQuestions, route, shouldThink } from "./router.js";

describe("router", () => {
  it("router: a plain message goes to Qwen", () => {
    expect(route("what's on Thursday?")).toEqual({ model: "qwen", text: "what's on Thursday?", reason: "default" });
  });

  const toClaude: Array<[message: string, rest: string]> = [
    ["ask Claude what we decided for SmartFil", "what we decided for SmartFil"],
    ["Ask Claude: plan my week", "plan my week"],
    ["tell claude, draft the proposal", "draft the proposal"],
    ["  TELL CLAUDE to review this", "to review this"],
    ["ask claude - why is the build red?", "why is the build red?"],
    ["Ask Claude.\nSummarise the thread", "Summarise the thread"],
  ];
  for (const [message, rest] of toClaude) {
    it(`router: "${message.trim().split("\n")[0]}" goes to Claude without the prefix`, () => {
      expect(route(message)).toEqual({ model: "claude", text: rest, reason: "asked" });
    });
  }

  it('router: "ask Claude" alone still goes to Claude', () => {
    expect(route("ask Claude")).toEqual({ model: "claude", text: "ask Claude", reason: "asked" });
  });

  const stayOnQwen = [
    "can you ask Claude about this?",
    "should I ask claude or not",
    "ask Claudette for the file",
    "ask Claude's opinion later",
    "askclaude something",
    "Claude, what's on today?",
    "use claude for this",
  ];
  for (const message of stayOnQwen) {
    it(`router: "${message}" stays on Qwen`, () => {
      expect(route(message).model).toBe("qwen");
    });
  }

  it("router: a coding task always goes to Claude", () => {
    expect(route("fix the booking bug", { task: true })).toEqual({
      model: "claude",
      text: "fix the booking bug",
      reason: "task",
    });
  });

  it("thinking: off for a quick lookup, on for a long ask", () => {
    expect(shouldThink("what's on tomorrow?")).toBe(false);
    expect(shouldThink("x".repeat(281))).toBe(true);
  });

  it("thinking: the request can force it either way", () => {
    expect(shouldThink("short", true)).toBe(true);
    expect(shouldThink("x".repeat(500), false)).toBe(false);
  });

  it("thinking: two short questions in one message turn it on, so the first one is not dropped", () => {
    expect(shouldThink("What's on Thursday? Did Nora message me today?")).toBe(true);
  });

  it("questions: counted from question marks, spoken clauses and Turkish and Arabic question words", () => {
    expect(countQuestions("What's on Thursday? Did Nora message me today?")).toBe(2);
    expect(countQuestions("what's on tomorrow and did Selin message me")).toBe(2);
    expect(countQuestions("When is the Parsa meeting, is Friday 2pm free, and what did Omar ask for?")).toBeGreaterThan(1);
    expect(countQuestions("Perşembe ne var? Bugün Kemal yazdı mı")).toBe(2);
    expect(countQuestions("ماذا لدي يوم الخميس؟ هل كتب كمال اليوم؟")).toBe(2);
  });

  it("questions: one question, or a request with 'and' in it, is one or none", () => {
    expect(countQuestions("what's on tomorrow?")).toBe(1);
    expect(countQuestions("Reply to Parsa and Kemal: see you at 6")).toBe(0);
    expect(countQuestions("Put lunch with Parsa and Kemal on Friday at 1")).toBe(0);
    expect(shouldThink("what's on tomorrow?")).toBe(false);
  });

  it("questions: a ? inside a link or quotes, and commas, are not extra questions", () => {
    expect(countQuestions("Is this page fine? https://example.com/search?q=padel&page=2")).toBe(1);
    expect(countQuestions('Did Parsa reply to "can you send it?" yet')).toBe(1);
    expect(countQuestions("Please, have a look at this, is it fine")).toBeLessThan(2);
    expect(shouldThink("Please, have a look at this, is it fine")).toBe(false);
  });
});
