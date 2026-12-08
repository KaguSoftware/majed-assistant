import { initializeLogger, llm } from "@livekit/agents";
import { beforeAll, describe, expect, it } from "vitest";
import { BrainLLM, createSpokenReporter, turnForSpoken } from "./adapters.js";
import { BrainError, createBrainClient, type BrainChatEvent, type BrainClient } from "./brain.js";

beforeAll(() => initializeLogger({ pretty: false, level: "silent" }));

const CONVERSATION = "11111111-1111-4111-8111-111111111111";
const T1 = "22222222-2222-4222-8222-222222222222";
const T2 = "33333333-3333-4333-8333-333333333333";

function fakeBrain(turns: Array<{ turnId: string; text: string }>) {
  const spoken: Array<{ turnId: string; text: string }> = [];
  let next = 0;
  const brain: BrainClient = {
    async transcribe() {
      return { text: "", language: "en" };
    },
    async *chat() {
      const turn = turns[next++]!;
      const events: BrainChatEvent[] = [
        { type: "turn.started", turnId: turn.turnId, conversationId: CONVERSATION },
        { type: "text.delta", text: turn.text },
        { type: "turn.finished", conversationId: CONVERSATION, answer: turn.text },
      ];
      for (const event of events) yield event;
    },
    async spoken(turnId, text) {
      spoken.push({ turnId, text });
    },
  };
  return { brain, spoken };
}

function userSaid(text: string) {
  const ctx = llm.ChatContext.empty();
  ctx.addMessage({ role: "user", content: text });
  return ctx;
}

async function ask(model: BrainLLM, text: string) {
  for await (const _ of model.chat({ chatCtx: userSaid(text) })) void _;
}

const assistantSaid = (content: string, interrupted: boolean) => llm.ChatMessage.create({ role: "assistant", content, interrupted });

describe("spoken text from the worker", () => {
  it("brain client: sends what was spoken to /v1/turns/:id/spoken with the local token and the opt-in header", async () => {
    let seen: { url: string; init: RequestInit } | undefined;
    const fakeFetch = (async (url: string, init: RequestInit) => {
      seen = { url, init };
      return Response.json({ turnId: T1, answer: "Two meetings.", stopReason: "interrupted" });
    }) as unknown as typeof fetch;
    await createBrainClient("http://127.0.0.1:8787", "local-token", fakeFetch).spoken(T1, "Two meetings.");
    expect(seen?.url).toBe(`http://127.0.0.1:8787/v1/turns/${T1}/spoken`);
    const headers = seen?.init.headers as Record<string, string>;
    expect(headers.authorization).toBe("Bearer local-token");
    expect(headers["x-assistant-stop-reasons"]).toBe("interrupted");
    expect(JSON.parse(String(seen?.init.body))).toEqual({ spoken: "Two meetings." });
  });

  it("brain client: a refusal comes back as a BrainError with the brain's code", async () => {
    const fakeFetch = (async () => Response.json({ error: { code: "stale", message: "too old" } }, { status: 409 })) as unknown as typeof fetch;
    await expect(createBrainClient("http://127.0.0.1:8787", "t", fakeFetch).spoken(T1, "x")).rejects.toMatchObject({ status: 409, code: "stale" });
  });

  it("brain llm: remembers each turn's id and the text it streamed, newest last", async () => {
    const { brain } = fakeBrain([
      { turnId: T1, text: "Two meetings tomorrow." },
      { turnId: T2, text: "The first is at ten." },
    ]);
    const model = new BrainLLM(brain);
    await ask(model, "what is on tomorrow?");
    await ask(model, "when is the first?");
    expect(model.recentTurns).toEqual([
      { turnId: T1, text: "Two meetings tomorrow." },
      { turnId: T2, text: "The first is at ten." },
    ]);
  });

  it("turn for spoken: the newest turn whose text starts with what was spoken, spaces evened out", () => {
    const turns = [
      { turnId: T1, text: "Two meetings tomorrow. The first is at ten." },
      { turnId: T2, text: "Two meetings  tomorrow, both online." },
    ];
    expect(turnForSpoken(turns, "Two meetings tomorrow.")).toBe(T1);
    expect(turnForSpoken(turns, "Two meetings\ntomorrow")).toBe(T2);
    expect(turnForSpoken(turns, "Something it never said")).toBeUndefined();
    expect(turnForSpoken(turns, "   ")).toBeUndefined();
  });

  it("reporter: an interrupted answer is reported with the text actually spoken, for its turn", async () => {
    const { brain, spoken } = fakeBrain([{ turnId: T1, text: "Two meetings tomorrow. The first is at ten." }]);
    const model = new BrainLLM(brain);
    await ask(model, "what is on tomorrow?");
    await createSpokenReporter(model, brain, () => {})(assistantSaid("Two meetings tomorrow.", true));
    expect(spoken).toEqual([{ turnId: T1, text: "Two meetings tomorrow." }]);
  });

  it("reporter: an answer spoken to the end, my own words, or text from no known turn are not reported", async () => {
    const { brain, spoken } = fakeBrain([{ turnId: T1, text: "Two meetings tomorrow." }]);
    const model = new BrainLLM(brain);
    await ask(model, "what is on tomorrow?");
    const report = createSpokenReporter(model, brain, () => {});
    await report(assistantSaid("Two meetings tomorrow.", false));
    await report(llm.ChatMessage.create({ role: "user", content: "Two meetings", interrupted: true }));
    await report(assistantSaid("Something else entirely", true));
    expect(spoken).toEqual([]);
  });

  it("reporter: a refusal from the brain is logged and never breaks the conversation", async () => {
    const { brain } = fakeBrain([{ turnId: T1, text: "Two meetings tomorrow." }]);
    brain.spoken = async () => {
      throw new BrainError(409, "stale", "too old");
    };
    const model = new BrainLLM(brain);
    await ask(model, "what is on tomorrow?");
    const logged: string[] = [];
    await expect(createSpokenReporter(model, brain, (line) => logged.push(line))(assistantSaid("Two meetings", true))).resolves.toBeUndefined();
    expect(logged).toEqual(["spoken text not recorded: stale"]);
  });

  it("brain llm: the next chat waits for a pending spoken report, so that turn's history holds only what was heard", async () => {
    const order: string[] = [];
    const { brain } = fakeBrain([
      { turnId: T1, text: "Two meetings tomorrow. The first is at ten." },
      { turnId: T2, text: "At ten." },
    ]);
    const chat = brain.chat.bind(brain);
    brain.chat = (message, conversationId, signal) => {
      order.push("chat");
      return chat(message, conversationId, signal);
    };
    brain.spoken = async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      order.push("spoken");
    };
    const model = new BrainLLM(brain);
    await ask(model, "what is on tomorrow?");
    // The worker does not wait for the report, exactly like this.
    void createSpokenReporter(model, brain, () => {})(assistantSaid("Two meetings tomorrow.", true));
    await ask(model, "when is the first?");
    expect(order).toEqual(["chat", "spoken", "chat"]);
  });

  it("brain llm: a spoken report that never answers holds the next chat back only briefly", async () => {
    const { brain } = fakeBrain([
      { turnId: T1, text: "Two meetings tomorrow." },
      { turnId: T2, text: "At ten." },
    ]);
    brain.spoken = () => new Promise(() => {});
    const model = new BrainLLM(brain, { spokenWaitMs: 50 });
    await ask(model, "what is on tomorrow?");
    void createSpokenReporter(model, brain, () => {})(assistantSaid("Two meetings", true));
    const started = Date.now();
    await ask(model, "when?");
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(model.recentTurns.at(-1)?.turnId).toBe(T2);
  });
});
