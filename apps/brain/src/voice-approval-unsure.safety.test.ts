import { describe, expect, it } from "vitest";
import { testBrain, type ScriptedReply } from "./testing/fakes.js";
import { UNSURE_APPROVAL, UNSURE_AVERAGE } from "./voice-approval.js";

/** The turn that makes one pending draft: a mail to Ali. Two model calls. */
const draftReply: ScriptedReply[] = [
  { toolCalls: [{ name: "mail_send", arguments: { to: "ali@example.com", text: "on my way" } }] },
  { content: 'To Ali: "on my way". Say approved to send it.' },
];

const UNSURE = { unsure: true, average: 0.3, words: 2 };
const SURE = { unsure: false, average: 0.92, words: 2 };

async function pending(t: ReturnType<typeof testBrain>) {
  return (await t.call("GET", "/v1/drafts?status=pending")).json.drafts as Array<{ id: string; payloadHash: string; status: string }>;
}

describe("voice approval: an unsure recognition never approves", () => {
  it("voice approval: an unsure 'send it' does not approve the pending draft", async () => {
    const t = testBrain({ ollama: [...draftReply] });
    const first = await t.chat("tell Ali I'm on my way", { voice: "continue" });
    const before = await pending(t);
    const turn = await t.chat("send it", { voice: "continue", recognition: UNSURE });
    expect(t.sent).toEqual([]);
    expect(turn.finished?.answer).toBe(UNSURE_APPROVAL.en);
    expect(turn.finished?.stopReason).toBe("answered");
    expect(turn.finished?.conversationId).toBe(first.finished?.conversationId);
    // Still pending and unchanged: same id, same hash, same status.
    expect(await pending(t)).toEqual(before);
    expect(before).toHaveLength(1);
    expect(t.cloudRows.some((r) => r.kind === "draft_approved" || r.kind === "draft_executed")).toBe(false);
  });

  it("voice approval: an unsure approval is not passed to the model", async () => {
    // A third reply is there for the model to use if the text ever reached it.
    const t = testBrain({ ollama: [...draftReply, { content: "Sent!" }] });
    await t.chat("tell Ali I'm on my way", { voice: "continue" });
    const turn = await t.chat("send it", { voice: "continue", recognition: UNSURE });
    expect(t.ollama.requests).toHaveLength(2);
    expect(turn.events.some((e) => e.type === "text.delta" || e.type === "tool.call")).toBe(false);
    expect(t.sent).toEqual([]);
  });

  it("voice approval: a low average refuses even when unsure is false", async () => {
    const t = testBrain({ ollama: [...draftReply] });
    await t.chat("tell Ali I'm on my way", { voice: "continue" });
    const turn = await t.chat("approved", { voice: "continue", recognition: { unsure: false, average: UNSURE_AVERAGE - 0.01, words: 1 } });
    expect(t.sent).toEqual([]);
    expect(turn.finished?.answer).toBe(UNSURE_APPROVAL.en);
    expect(await pending(t)).toHaveLength(1);
  });

  it("voice approval: the low-average line is 0.5, matching the helper's 'not sure' line, and 0.5 itself is sure enough", async () => {
    expect(UNSURE_AVERAGE).toBe(0.5);
    const t = testBrain({ ollama: [...draftReply] });
    await t.chat("tell Ali I'm on my way", { voice: "continue" });
    await t.chat("approved", { voice: "continue", recognition: { unsure: false, average: 0.5, words: 1 } });
    expect(t.sent).toEqual([{ to: "ali@example.com", text: "on my way" }]);
  });

  it("voice approval: after an unsure refusal, a clear 'approved' approves the same draft", async () => {
    const t = testBrain({ ollama: [...draftReply] });
    const first = await t.chat("tell Ali I'm on my way", { voice: "continue" });
    const draftId = first.drafts[0]?.id;
    await t.chat("send it", { voice: "continue", recognition: UNSURE });
    const retry = await t.chat("approved", { voice: "continue", recognition: SURE });
    expect(t.sent).toEqual([{ to: "ali@example.com", text: "on my way" }]);
    expect(retry.finished?.answer).toBe("Done: Mail to ali@example.com.");
    expect((await t.call("GET", `/v1/drafts/${draftId}`)).json.draft.status).toBe("executed");
    expect(t.ollama.requests).toHaveLength(2);
  });

  it("voice approval: after two unsure refusals, a clear 'approved' with no recognition field approves the same draft", async () => {
    const t = testBrain({ ollama: [...draftReply] });
    await t.chat("tell Ali I'm on my way", { voice: "continue" });
    await t.chat("send it", { voice: "continue", recognition: UNSURE });
    await t.chat("approved", { voice: "continue", recognition: { unsure: false, average: 0.2, words: 1 } });
    expect(t.sent).toEqual([]);
    await t.chat("approved", { voice: "continue" });
    expect(t.sent).toEqual([{ to: "ali@example.com", text: "on my way" }]);
  });

  it("safety: an unsure refusal does not let a later approval reach past an ordinary answer", async () => {
    const t = testBrain({ ollama: [...draftReply, { content: "It is 5 pm." }] });
    await t.chat("tell Ali I'm on my way", { voice: "continue" });
    await t.chat("send it", { voice: "continue", recognition: UNSURE });
    await t.chat("what time is it", { voice: "continue" });
    const turn = await t.chat("approved", { voice: "continue", recognition: SURE });
    expect(t.sent).toEqual([]);
    expect(turn.finished?.answer).toContain("nothing was sent");
  });

  it("voice approval: a clear approval with recognition sure still approves", async () => {
    const t = testBrain({ ollama: [...draftReply] });
    await t.chat("tell Ali I'm on my way", { voice: "continue" });
    const turn = await t.chat("send it", { voice: "continue", recognition: SURE });
    expect(t.sent).toEqual([{ to: "ali@example.com", text: "on my way" }]);
    expect(turn.finished?.answer).toBe("Done: Mail to ali@example.com.");
  });

  it("voice approval: a clear approval with no recognition field still approves", async () => {
    const t = testBrain({ ollama: [...draftReply] });
    await t.chat("tell Ali I'm on my way", { voice: "continue" });
    const turn = await t.chat("send it", { voice: "continue" });
    expect(t.sent).toEqual([{ to: "ali@example.com", text: "on my way" }]);
    expect(turn.finished?.answer).toBe("Done: Mail to ali@example.com.");
  });

  it("voice approval: an unsure non-approval question is answered normally", async () => {
    const t = testBrain({ ollama: [{ content: "It is 5 pm." }] });
    const turn = await t.chat("what time is it", { voice: "continue", recognition: UNSURE });
    expect(turn.finished?.answer).toBe("It is 5 pm.");
    expect(t.ollama.requests).toHaveLength(1);
    expect(t.logs).toEqual([]);
  });

  it("voice approval: an unsure Turkish 'onayla' is refused, in Turkish", async () => {
    const t = testBrain({ ollama: [...draftReply] });
    await t.chat("Ali'ye yoldayım de", { voice: "continue" });
    const turn = await t.chat("evet onayla", { voice: "continue", recognition: UNSURE });
    expect(t.sent).toEqual([]);
    expect(turn.finished?.answer).toBe(UNSURE_APPROVAL.tr);
    expect(await pending(t)).toHaveLength(1);
    await t.chat("onayla", { voice: "continue", recognition: SURE });
    expect(t.sent).toEqual([{ to: "ali@example.com", text: "on my way" }]);
  });

  it("voice approval: an unsure Arabic 'ارسل' is refused, in Arabic", async () => {
    const t = testBrain({ ollama: [...draftReply] });
    await t.chat("قل لعلي إني بالطريق", { voice: "continue" });
    const turn = await t.chat("ارسل", { voice: "continue", recognition: UNSURE });
    expect(t.sent).toEqual([]);
    expect(turn.finished?.answer).toBe(UNSURE_APPROVAL.ar);
    expect(await pending(t)).toHaveLength(1);
    await t.chat("موافق", { voice: "continue" });
    expect(t.sent).toEqual([{ to: "ali@example.com", text: "on my way" }]);
  });

  it("voice approval: the unsure line says it is my approval that was not heard, that nothing was approved, and to say it again", () => {
    expect(UNSURE_APPROVAL.en).toBe("I'm not sure I heard your approval. Nothing was approved; the draft is still waiting. Say it again clearly.");
    expect(UNSURE_APPROVAL.tr).toMatch(/onay/i);
    expect(UNSURE_APPROVAL.ar).toMatch(/موافقت/u);
  });

  it("safety: the wake phrase still never approves, with or without the recognition field", async () => {
    const t = testBrain({ ollama: [...draftReply, { content: "Okay." }, { content: "Okay." }] });
    const first = await t.chat("tell Ali I'm on my way");
    const conversationId = first.finished!.conversationId;
    await t.chat("approved", { conversationId, recognition: SURE });
    await t.chat("approved", { conversationId, recognition: UNSURE });
    expect(t.sent).toEqual([]);
    expect(await pending(t)).toHaveLength(1);
  });

  it("voice approval: the refusal is logged with its code and numbers, never the transcript", async () => {
    const t = testBrain({ ollama: [...draftReply] });
    await t.chat("tell Ali I'm on my way", { voice: "continue" });
    const turn = await t.chat("send it", { voice: "continue", recognition: { unsure: true, average: 0.42, words: 2 } });
    expect(t.logs).toHaveLength(1);
    expect(t.logs[0]).toContain("unsure_recognition");
    expect(t.logs[0]).toContain("average=0.42");
    expect(t.logs[0]).toContain("words=2");
    expect(t.logs[0]).toContain(turn.finished!.turnId);
    expect(t.logs[0]).not.toMatch(/send/i);
  });

  it("privacy: the refusal sends nothing new to Supabase", async () => {
    const t = testBrain({ ollama: [...draftReply] });
    await t.chat("tell Ali I'm on my way", { voice: "continue" });
    const turn = await t.chat("send it", { voice: "continue", recognition: UNSURE });
    const rows = t.cloudRows.filter((r) => r.turn_id === turn.finished!.turnId);
    expect(rows.map((r) => r.kind).sort()).toEqual(["answer", "request"]);
    for (const r of rows) expect(Object.keys(r.meta).filter((k) => /unsure|average|words|recogni/i.test(k))).toEqual([]);
  });
});

describe("chat request: recognition", () => {
  it("chat request: a malformed recognition field is rejected", async () => {
    const t = testBrain();
    for (const recognition of [
      null,
      "unsure",
      {},
      { unsure: "yes", average: 0.4, words: 2 },
      { unsure: true, average: 1.5, words: 2 },
      { unsure: true, average: -0.1, words: 2 },
      { unsure: true, average: 0.4, words: -1 },
      { unsure: true, average: 0.4, words: 1.5 },
      { unsure: true, average: 0.4 },
      { unsure: true, average: 0.4, words: 2, text: "send it" },
    ]) {
      const turn = await t.chat("send it", { voice: "continue", recognition });
      expect(turn.response.status, JSON.stringify(recognition)).toBe(400);
      expect(((await turn.response.json()) as { error: { code: string } }).error.code).toBe("invalid_request");
    }
    expect(t.ollama.requests).toHaveLength(0);
  });
});
