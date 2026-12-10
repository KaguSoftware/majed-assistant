import { describe, expect, it } from "vitest";
import { feedbackSavedAnswer, parseFeedbackCommand } from "./feedback-command.js";
import { sweepFeedback } from "./feedback-sweep.js";
import { OPERATING_RULES } from "./prompt.js";
import { testBrain } from "./testing/fakes.js";

const conversationOf = (events: Array<{ type: string }>) =>
  (events.find((e) => e.type === "turn.started") as unknown as { conversationId: string }).conversationId;

describe("feedback command", () => {
  it("feedback command: catches the ways I say note this as an issue", () => {
    for (const yes of [
      "note this as an issue",
      "Note this as an issue, the meeting was at 3 not 4.",
      "log that as feedback: too long",
      "add this to the issues",
      "flag it as a bug",
      "mark this down as a problem",
      "save this as feedback",
      "issue: the free slots ignored Friday",
      "Feedback - you read the wrong chat",
      "that's a bug, note it",
      "this is an issue, write it down",
    ]) {
      expect(parseFeedbackCommand(yes), yes).toBeDefined();
    }
  });

  it("feedback command: leaves ordinary questions about issues alone", () => {
    for (const no of [
      "what issues are open in TouchPadel?",
      "note that I have a meeting at 3",
      "add a note to my pinboard",
      "any feedback from the client?",
      "how many bugs do we have per project",
      "",
    ]) {
      expect(parseFeedbackCommand(no), no).toBeUndefined();
    }
  });

  it("feedback command: an issue is a thumbs down and praise is a thumbs up", () => {
    expect(parseFeedbackCommand("note this as an issue, it was wrong")?.rating).toBe("down");
    expect(parseFeedbackCommand("save this as feedback: that answer was perfect")?.rating).toBe("up");
    expect(parseFeedbackCommand("save this as feedback: not perfect, too long")?.rating).toBe("down");
  });

  it("feedback command: saves the note on the answer before it, runs no model, and says it was saved", async () => {
    const t = testBrain({ ollama: [{ content: "You have two meetings tomorrow." }] });
    const first = await t.chat("what's on tomorrow?");
    const conversationId = conversationOf(first.events);
    const firstTurn = (first.finished as { turnId: string }).turnId;
    const before = t.ollama.requests.length;

    const { finished } = await t.chat("note this as an issue, you missed the 3pm call", { conversationId });

    expect(t.ollama.requests.length).toBe(before);
    expect(finished?.type === "turn.finished" && finished.answer).toBe(feedbackSavedAnswer("down", true));
    const owner = t.store.getTurn(firstTurn)!.userId;
    expect(t.store.feedback(owner)).toEqual([
      expect.objectContaining({ turnId: firstTurn, rating: "down", note: "note this as an issue, you missed the 3pm call" }),
    ]);
  });

  it("feedback command: a note in a new chat is saved on its own turn, and the answer says so", async () => {
    const t = testBrain({ ollama: [] });
    const { finished } = await t.chat("issue: the morning summary never arrived");
    const turnId = (finished as { turnId: string }).turnId;
    const owner = t.store.getTurn(turnId)!.userId;
    expect(t.store.feedback(owner)).toEqual([expect.objectContaining({ turnId, rating: "down" })]);
    expect(finished?.type === "turn.finished" && finished.answer).toMatch(/saved on its own/);
  });

  it("feedback command: the model is told it cannot save notes and must never claim it did", () => {
    expect(OPERATING_RULES).toContain("Never say something was noted, logged or saved unless a tool result says so.");
  });

  it("feedback sweep: saves earlier feedback messages once, on the answer before each, and a re-run adds nothing", async () => {
    // Messages from before the brain caught them: made here through the store, as the old brain would have logged them.
    const t = testBrain({ ollama: [{ content: "Your week is clear." }, { content: "Okay." }] });
    const first = await t.chat("am I free this week?");
    const conversationId = conversationOf(first.events);
    const firstTurn = (first.finished as { turnId: string }).turnId;
    const owner = t.store.getTurn(firstTurn)!.userId;
    const later = new Date(Date.parse(t.store.getTurn(firstTurn)!.createdAt) + 60_000).toISOString();
    // Logged the old way: the turn exists, no feedback row.
    t.store.startTurn({ id: "33333333-3333-4333-8333-333333333333", conversationId, userId: owner, createdAt: later, model: "qwen", routeReason: "default", request: "note this as an issue, Friday is not clear" });
    t.store.finishTurn({ id: "33333333-3333-4333-8333-333333333333", finishedAt: later, answer: "Noted!", stopReason: "answered", private: false, toolCalls: 0, durationMs: 10, costUsd: undefined });

    expect(sweepFeedback(t.store, owner, { dryRun: true }).items).toHaveLength(1);
    expect(t.store.feedback(owner)).toEqual([]);

    const r = sweepFeedback(t.store, owner);
    expect(r.saved).toBe(1);
    expect(t.store.feedback(owner)).toEqual([expect.objectContaining({ turnId: firstTurn, rating: "down", createdAt: later })]);
    expect(sweepFeedback(t.store, owner).saved).toBe(0);
  });
});
