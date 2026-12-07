import { describe, expect, it } from "vitest";
import { OPERATING_RULES } from "./prompt.js";

describe("operating rules", () => {
  it("prompt: tells the model to answer every question, use the clock's window, ask when unclear and say the window it read", () => {
    expect(OPERATING_RULES).toContain("Answer every question in the message, in order.");
    expect(OPERATING_RULES).toContain("never work out dates yourself");
    expect(OPERATING_RULES).toContain("needs_clarification");
    expect(OPERATING_RULES).toContain("say the window in your answer");
  });
});
