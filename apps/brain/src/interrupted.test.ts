import { z } from "zod";
import { describe, expect, it } from "vitest";
import type { ChatRequest } from "./ollama.js";
import { ChatEventSchema, ConversationResponseSchema, StopReasonSchema, acceptsInterrupted, type ChatEvent } from "./api.js";
import { OWNER, OWNER_TOKEN, fakeOllama, testBrain } from "./testing/fakes.js";

const CONVERSATION = "33333333-3333-4333-8333-333333333333";

/** The stop reasons the Kagu OS panel parses today. A client that has not opted in must only ever see these. */
const OldStopReason = z.enum(["answered", "step_cap", "claude_limit", "error"]);
const OldConversation = ConversationResponseSchema.extend({
  turns: z.array(ConversationResponseSchema.shape.turns.element.extend({ stopReason: OldStopReason })),
});

const aborted = () => Object.assign(new Error("This operation was aborted"), { name: "AbortError" });

/**
 * Runs one turn whose model streams `pieces` and then the caller goes away
 * (Majed talks over the live voice answer), like a real streaming Ollama
 * request that is aborted part-way. `interrupted` is the client's opt-in.
 */
async function cutOffTurn(t: ReturnType<typeof testBrain>, pieces: string[], options: { interrupted?: boolean } = { interrupted: true }) {
  const abort = new AbortController();
  t.ollama.chat = async (request) => {
    for (const piece of pieces) request.onDelta?.(piece);
    abort.abort();
    throw aborted();
  };
  const events: ChatEvent[] = [];
  await t.brain.runTurn(OWNER, CONVERSATION, { message: "tell me about tomorrow" }, (event) => events.push(ChatEventSchema.parse(event)), abort.signal, options);
  await t.cloud.flush().catch(() => {});
  const finished = events.find((e) => e.type === "turn.finished");
  if (finished?.type !== "turn.finished") throw new Error("no turn.finished");
  return finished;
}

/** A chat over HTTP that the client closes after the first streamed text, as the panel's Stop button or a closed tab does. */
async function httpCutOff(t: ReturnType<typeof testBrain>, headers: Record<string, string> = {}) {
  t.ollama.chat = async (request: ChatRequest) => {
    request.onDelta?.("Tomorrow you have ");
    // A real Ollama stream keeps going until the brain aborts it because the client left.
    await new Promise((resolve) => {
      request.signal?.addEventListener("abort", resolve);
      setTimeout(resolve, 2000);
    });
    throw aborted();
  };
  const response = await t.api.request("/v1/chat", {
    method: "POST",
    headers: { authorization: `Bearer ${OWNER_TOKEN}`, "content-type": "application/json", ...headers },
    body: JSON.stringify({ message: "tell me about tomorrow", conversationId: CONVERSATION }),
  });
  // Read until the first text arrives, then close the stream, as the panel's Stop button does.
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let seen = "";
  while (!seen.includes("text.delta")) {
    const { value, done } = await reader.read();
    if (done) break;
    seen += value;
  }
  await reader.cancel();
  // Let the turn finish storing after the stream closed.
  for (let i = 0; i < 200 && !t.store.turns(CONVERSATION).at(-1)?.stopReason; i++) await new Promise((r) => setTimeout(r, 5));
}

async function readBack(t: ReturnType<typeof testBrain>, id: string, headers: Record<string, string> = {}) {
  const response = await t.api.request(`/v1/conversations/${id}`, { headers: { authorization: `Bearer ${OWNER_TOKEN}`, ...headers } });
  return (await response.json()) as unknown;
}

describe("interrupted turns (live voice: Majed talks over the answer)", () => {
  it("api: interrupted is a stop reason, and the opt-in header is read in any case and in a list", () => {
    expect(StopReasonSchema.parse("interrupted")).toBe("interrupted");
    expect(acceptsInterrupted("interrupted")).toBe(true);
    expect(acceptsInterrupted("other, Interrupted ")).toBe(true);
    expect(acceptsInterrupted(undefined)).toBe(false);
    expect(acceptsInterrupted("interrupt")).toBe(false);
  });

  it("opt-in: an opted-in client's cut-off turn keeps the streamed text with stop reason interrupted, not error", async () => {
    const t = testBrain();
    const finished = await cutOffTurn(t, ["Tomorrow you have ", "two meetings. The first "]);
    expect(finished).toMatchObject({ stopReason: "interrupted", answer: "Tomorrow you have two meetings. The first" });
    expect(t.store.turns(CONVERSATION).at(-1)).toMatchObject({ answer: "Tomorrow you have two meetings. The first", stopReason: "interrupted" });
  });

  it("opt-in: a client that has not opted in gets the turn exactly as before: \"Stopped.\" and error", async () => {
    const t = testBrain();
    const finished = await cutOffTurn(t, ["Tomorrow you have "], {});
    expect(finished).toMatchObject({ stopReason: "error", answer: "Stopped." });
    expect(t.store.turns(CONVERSATION).at(-1)).toMatchObject({ answer: "Stopped.", stopReason: "error" });
  });

  it("panel: a Stop press or closed tab without the header reads back exactly as before, parseable by the panel's old enum", async () => {
    const t = testBrain();
    await httpCutOff(t);
    const id = CONVERSATION;
    const saved = OldConversation.parse(await readBack(t, id));
    expect(saved.turns.at(-1)).toMatchObject({ answer: "Stopped.", stopReason: "error" });
  });

  it("voice-live: a client that sends the header gets interrupted, on the stream's turn and reading it back", async () => {
    const t = testBrain();
    await httpCutOff(t, { "x-assistant-stop-reasons": "interrupted" });
    const id = CONVERSATION;
    const saved = ConversationResponseSchema.parse(await readBack(t, id, { "x-assistant-stop-reasons": "interrupted" }));
    expect(saved.turns.at(-1)).toMatchObject({ answer: "Tomorrow you have", stopReason: "interrupted" });
  });

  it("panel: a conversation cut off in live voice reads back as error, parseable by the old enum, for a client without the header", async () => {
    const t = testBrain();
    await cutOffTurn(t, ["Half an answer."]);
    const saved = OldConversation.parse(await readBack(t, CONVERSATION));
    expect(saved.turns.at(-1)).toMatchObject({ answer: "Half an answer.", stopReason: "error" });
    const optedIn = ConversationResponseSchema.parse(await readBack(t, CONVERSATION, { "x-assistant-stop-reasons": "interrupted" }));
    expect(optedIn.turns.at(-1)?.stopReason).toBe("interrupted");
  });

  it("interrupted: cut off before any text, the answer is \"Stopped.\" and the stop reason is still interrupted", async () => {
    const t = testBrain();
    expect(await cutOffTurn(t, [])).toMatchObject({ stopReason: "interrupted", answer: "Stopped." });
  });

  it("interrupted: thinking is left out of the kept text, even when cut off before its closing tag", async () => {
    const t = testBrain();
    expect(await cutOffTurn(t, ["<think>who is Sara</think>Sara is ", "late."])).toMatchObject({ answer: "Sara is late." });
    expect(await cutOffTurn(testBrain(), ["<think>still thinking about"])).toMatchObject({ answer: "Stopped." });
  });

  it("interrupted: the next turn's model sees what was already said, so it is not lost", async () => {
    const t = testBrain();
    await cutOffTurn(t, ["Tomorrow you have two meetings."]);
    const scripted = fakeOllama([{ content: "The second is at three." }]);
    t.ollama.chat = scripted.chat;
    const events: ChatEvent[] = [];
    await t.brain.runTurn(OWNER, CONVERSATION, { message: "and the second?" }, (e) => events.push(e), new AbortController().signal, { interrupted: true });
    expect(scripted.requests[0]?.messages.map((m) => m.content)).toContain("Tomorrow you have two meetings.");
    expect(events.find((e) => e.type === "turn.finished")).toMatchObject({ stopReason: "answered" });
  });

  it("interrupted: text from separate model rounds is kept as separate paragraphs, not run together", async () => {
    const t = testBrain();
    const abort = new AbortController();
    let round = 0;
    t.ollama.chat = async (request) => {
      round += 1;
      if (round === 1) {
        request.onDelta?.("Let me look.");
        return { content: "Let me look.", toolCalls: [{ name: "dummy_list_notes", arguments: {} }], promptTokens: 1, outputTokens: 1 };
      }
      request.onDelta?.("You have no notes");
      abort.abort();
      throw aborted();
    };
    const events: ChatEvent[] = [];
    await t.brain.runTurn(OWNER, CONVERSATION, { message: "my notes?" }, (e) => events.push(e), abort.signal, { interrupted: true });
    expect(events.find((e) => e.type === "turn.finished")).toMatchObject({ stopReason: "interrupted", answer: "Let me look.\n\nYou have no notes" });
  });

  it("interrupted: cut off while a tool runs, the turn ends interrupted and makes no draft", async () => {
    const t = testBrain();
    const abort = new AbortController();
    let round = 0;
    t.ollama.chat = async (request) => {
      round += 1;
      if (round === 1) {
        request.onDelta?.("Checking your notes.");
        // Majed talks over it while the tool call is under way.
        queueMicrotask(() => abort.abort());
        return { content: "Checking your notes.", toolCalls: [{ name: "dummy_list_notes", arguments: {} }], promptTokens: 1, outputTokens: 1 };
      }
      if (request.signal?.aborted) throw aborted();
      return { content: "unreachable", toolCalls: [], promptTokens: 1, outputTokens: 1 };
    };
    const events: ChatEvent[] = [];
    await t.brain.runTurn(OWNER, CONVERSATION, { message: "my notes?" }, (e) => events.push(e), abort.signal, { interrupted: true });
    expect(events.find((e) => e.type === "turn.finished")).toMatchObject({ stopReason: "interrupted", answer: "Checking your notes." });
    expect(events.some((e) => e.type === "draft.created")).toBe(false);
    expect(await t.brain.gateway.listDrafts()).toEqual([]);
  });

  it("safety: cut off after a draft is made, the draft stays pending and nothing is sent", async () => {
    const t = testBrain();
    const abort = new AbortController();
    let round = 0;
    t.ollama.chat = async (request) => {
      round += 1;
      if (round === 1) return { content: "", toolCalls: [{ name: "mail_send", arguments: { to: "sara@example.com", text: "On my way" } }], promptTokens: 1, outputTokens: 1 };
      request.onDelta?.("I drafted the mail to Sara");
      abort.abort();
      throw aborted();
    };
    const events: ChatEvent[] = [];
    await t.brain.runTurn(OWNER, CONVERSATION, { message: "tell Sara I am on my way" }, (e) => events.push(e), abort.signal, { interrupted: true });
    expect(events.find((e) => e.type === "turn.finished")).toMatchObject({ stopReason: "interrupted" });
    const drafts = await t.brain.gateway.listDrafts();
    expect(drafts.map((d) => d.status)).toEqual(["pending"]);
    expect(t.sent).toEqual([]);
  });

  it("interrupted: a failure while nobody went away is still an error", async () => {
    const t = testBrain();
    t.ollama.chat = async () => {
      throw new Error("ollama crashed");
    };
    const events: ChatEvent[] = [];
    await t.brain.runTurn(OWNER, CONVERSATION, { message: "hello" }, (e) => events.push(e), new AbortController().signal, { interrupted: true });
    expect(events.find((e) => e.type === "turn.finished")).toMatchObject({ stopReason: "error" });
  });

  it("interrupted: an ask-Claude turn cut off keeps what Claude streamed and its cost", async () => {
    const t = testBrain();
    const abort = new AbortController();
    t.claude.claude.run = async (input) => {
      input.onDelta("Claude says ");
      input.onDelta("hello");
      abort.abort();
      return { ok: false, answer: "Stopped.", costUsd: 0.01, numTurns: 1, subtype: "no_result" };
    };
    const events: ChatEvent[] = [];
    await t.brain.runTurn(OWNER, CONVERSATION, { message: "ask Claude say hello" }, (e) => events.push(e), abort.signal, { interrupted: true });
    expect(events.find((e) => e.type === "turn.finished")).toMatchObject({ stopReason: "interrupted", answer: "Claude says hello", costUsd: 0.01 });
  });

  it("interrupted: private turns still send no answer text to the cloud log", async () => {
    const t = testBrain();
    t.store.openConversation(CONVERSATION, OWNER.userId, new Date().toISOString());
    t.store.updateConversation(CONVERSATION, { private: true, taintedBy: [] });
    await cutOffTurn(t, ["Sara wrote that she is late."]);
    expect(t.cloudRows.filter((row) => row.kind === "answer").at(-1)).toMatchObject({ private: true, text: null });
    expect(JSON.stringify(t.cloudRows)).not.toContain("Sara wrote");
  });
});
