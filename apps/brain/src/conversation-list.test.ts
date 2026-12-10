import { describe, expect, it } from "vitest";
import { ConversationListResponseSchema } from "./api.js";
import { ADMIN_TOKEN, testBrain } from "./testing/fakes.js";

type Started = { conversationId: string };
const idOf = (events: Array<{ type: string }>) => (events.find((e) => e.type === "turn.started") as unknown as Started).conversationId;

function clockBrain(replies: number) {
  let t = Date.parse("2026-12-10T09:00:00Z");
  const b = testBrain({ ollama: Array.from({ length: replies }, (_, i) => ({ content: `Answer ${i + 1} about the SmartFil proposal.` })), now: () => new Date(t) });
  return { ...b, wait: (minutes: number) => (t += minutes * 60_000) };
}

describe("chat list", () => {
  it("chat list: lists my chats newest first, titled by my first question, with the turn count", async () => {
    const b = clockBrain(3);
    const a = idOf((await b.chat("what's on tomorrow?")).events);
    b.wait(5);
    await b.chat("and Friday?", { conversationId: a });
    b.wait(5);
    const c = idOf((await b.chat("summarise the TouchPadel issues")).events);
    const { status, json } = await b.call("GET", "/v1/conversations");
    expect(status).toBe(200);
    const list = ConversationListResponseSchema.parse(json).conversations;
    expect(list.map((x) => x.conversationId)).toEqual([c, a]);
    expect(list[1]).toMatchObject({ title: "what's on tomorrow?", lastRequest: "and Friday?", turns: 2, voice: false });
  });

  it("chat list: search finds a chat by anything I asked or anything it answered", async () => {
    const b = clockBrain(2);
    const a = idOf((await b.chat("what's on tomorrow?")).events);
    b.wait(1);
    const c = idOf((await b.chat("how is Parsa doing")).events);
    const byQuestion = ConversationListResponseSchema.parse((await b.call("GET", "/v1/conversations?q=parsa")).json).conversations;
    expect(byQuestion.map((x) => x.conversationId)).toEqual([c]);
    const byAnswer = ConversationListResponseSchema.parse((await b.call("GET", "/v1/conversations?q=SmartFil")).json).conversations;
    expect(byAnswer.map((x) => x.conversationId).sort()).toEqual([a, c].sort());
    expect(ConversationListResponseSchema.parse((await b.call("GET", "/v1/conversations?q=100%25")).json).conversations).toEqual([]);
  });

  it("chat list: marks the chat push-to-talk is continuing", async () => {
    const b = clockBrain(2);
    await b.chat("typed question");
    b.wait(1);
    const v = idOf((await b.chat("what's on today?", { voice: "continue" })).events);
    const list = ConversationListResponseSchema.parse((await b.call("GET", "/v1/conversations")).json).conversations;
    expect(list.find((x) => x.voice)?.conversationId).toBe(v);
    expect(list.filter((x) => x.voice)).toHaveLength(1);
  });

  it("chat list: another admin never sees my chats", async () => {
    const b = clockBrain(1);
    await b.chat("my private question");
    const theirs = ConversationListResponseSchema.parse((await b.call("GET", "/v1/conversations", undefined, ADMIN_TOKEN)).json).conversations;
    expect(theirs).toEqual([]);
  });
});
