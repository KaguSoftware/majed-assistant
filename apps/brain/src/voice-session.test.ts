import { describe, expect, it } from "vitest";
import { testBrain } from "./testing/fakes.js";
import { isNewConversationCommand } from "./voice-session.js";

type Started = { type: "turn.started"; conversationId: string; continued?: boolean };
const started = (events: Array<{ type: string }>) => events.find((e) => e.type === "turn.started") as unknown as Started;

/** A brain on a hand-wound clock, so the 30-minute window can be crossed. */
function voiceBrain(replies: number) {
  let t = Date.parse("2026-12-10T09:00:00Z");
  const brain = testBrain({ ollama: Array.from({ length: replies }, (_, i) => ({ content: `Answer ${i + 1}.` })), now: () => new Date(t) });
  return { ...brain, wait: (minutes: number) => (t += minutes * 60_000) };
}

describe("shared voice conversation", () => {
  it("voice session: a second voice question within 30 minutes continues the same conversation and says so", async () => {
    const b = voiceBrain(2);
    const first = started((await b.chat("what's on today?", { voice: "continue" })).events);
    b.wait(10);
    const second = started((await b.chat("and tomorrow?", { voice: "continue" })).events);
    expect(second.conversationId).toBe(first.conversationId);
    expect(first.continued).toBe(false);
    expect(second.continued).toBe(true);
    // The model saw the earlier question, so "and tomorrow?" has its context.
    const userTurns = b.ollama.requests[1]?.messages.filter((m) => m.role === "user").map((m) => m.content);
    expect(userTurns?.[0]).toBe("what's on today?");
  });

  it("voice session: after more than 30 minutes of quiet the next voice question starts a new conversation", async () => {
    const b = voiceBrain(2);
    const first = started((await b.chat("what's on today?", { voice: "continue" })).events);
    b.wait(31);
    const second = started((await b.chat("what's on today?", { voice: "continue" })).events);
    expect(second.conversationId).not.toBe(first.conversationId);
    expect(second.continued).toBe(false);
  });

  it("voice session: saying new conversation starts fresh at once, answers without the model, and the next question continues the new one", async () => {
    const b = voiceBrain(2);
    const first = started((await b.chat("what's on today?", { voice: "continue" })).events);
    const before = b.ollama.requests.length;
    const fresh = await b.chat("New conversation.", { voice: "continue" });
    expect(started(fresh.events).conversationId).not.toBe(first.conversationId);
    expect(b.ollama.requests.length).toBe(before);
    expect(fresh.finished?.type === "turn.finished" && fresh.finished.answer).toMatch(/new conversation/i);
    const next = started((await b.chat("what's on tomorrow?", { voice: "continue" })).events);
    expect(next.conversationId).toBe(started(fresh.events).conversationId);
  });

  it("voice session: the menu's new conversation (voice: new) starts fresh even within the window", async () => {
    const b = voiceBrain(2);
    const first = started((await b.chat("what's on today?", { voice: "continue" })).events);
    const second = started((await b.chat("what's on tomorrow?", { voice: "new" })).events);
    expect(second.conversationId).not.toBe(first.conversationId);
  });

  it("voice session: typed chats in the panel never join or move the voice conversation", async () => {
    const b = voiceBrain(3);
    const voice = started((await b.chat("what's on today?", { voice: "continue" })).events);
    const typed = started((await b.chat("draft nothing, just say hi")).events);
    expect(typed.conversationId).not.toBe(voice.conversationId);
    const again = started((await b.chat("and tomorrow?", { voice: "continue" })).events);
    expect(again.conversationId).toBe(voice.conversationId);
  });

  it("voice session: new conversation is understood however I say it, and a sentence that mentions it is not", () => {
    for (const yes of ["new conversation", "Start over.", "let's start fresh", "Hey bro, new chat", "start a new conversation please", "reset the conversation"]) expect(isNewConversationCommand(yes), yes).toBe(true);
    for (const no of ["is there a new conversation in WhatsApp?", "start over the booking task", "new conversation with Parsa about the proposal"]) expect(isNewConversationCommand(no), no).toBe(false);
  });
});
