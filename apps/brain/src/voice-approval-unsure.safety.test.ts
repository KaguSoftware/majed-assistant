import { describe, expect, it } from "vitest";
import { testBrain, type ScriptedReply } from "./testing/fakes.js";
import { NOTHING_TO_APPROVE, RESTARTED_SINCE_REFUSAL, UNSURE_APPROVAL, UNSURE_AVERAGE } from "./voice-approval.js";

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

  it("voice approval: the unsure line says, in each language, that my approval was not heard, nothing was approved, the draft waits, and to say it again", () => {
    expect(UNSURE_APPROVAL.en).toBe("I'm not sure I heard your approval. Nothing was approved; the draft is still waiting. Say it again clearly.");
    expect(UNSURE_APPROVAL.tr).toBe("Onayını doğru duyduğumdan emin değilim. Hiçbir şey onaylanmadı, taslak hâlâ bekliyor. Lütfen net bir şekilde tekrar söyle.");
    expect(UNSURE_APPROVAL.ar).toBe("لست متأكدًا من أنني سمعت موافقتك. لم يُنفَّذ أي شيء، والمسودة ما زالت بانتظارك. قلها مرة أخرى بوضوح.");
    const parts = {
      en: { heard: "not sure I heard your approval", nothing: "Nothing was approved", waits: "the draft is still waiting", again: "Say it again" },
      tr: { heard: "Onayını doğru duyduğumdan emin değilim", nothing: "Hiçbir şey onaylanmadı", waits: "taslak hâlâ bekliyor", again: "tekrar söyle" },
      ar: { heard: "سمعت موافقتك", nothing: "لم يُنفَّذ أي شيء", waits: "المسودة ما زالت بانتظارك", again: "قلها مرة أخرى" },
    } as const;
    for (const lang of ["en", "tr", "ar"] as const) {
      for (const phrase of Object.values(parts[lang])) expect(UNSURE_APPROVAL[lang], `${lang}: ${phrase}`).toContain(phrase);
    }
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
    // A dummy note, not mail: a mail draft makes the conversation private, and private rows carry no text at all.
    const t = testBrain({ ollama: [{ toolCalls: [{ name: "dummy_add_note", arguments: { text: "milk" } }] }, { content: "Say approved." }] });
    await t.chat("note milk", { voice: "continue" });
    expect(await pending(t)).toHaveLength(1);
    const turn = await t.chat("send it", { voice: "continue", recognition: UNSURE });
    const rows = t.cloudRows.filter((r) => r.turn_id === turn.finished!.turnId);
    expect(rows.map((r) => r.kind).sort()).toEqual(["answer", "request"]);
    // Exactly what main sends for any spoken-approval turn: the words said and the fixed answer, no recognition numbers.
    expect(rows.find((r) => r.kind === "request")).toMatchObject({ text: "send it", private: false, tool: null, meta: { route_reason: "default", chars: 7 } });
    expect(rows.find((r) => r.kind === "request")!.meta).toEqual({ route_reason: "default", chars: 7 });
    expect(rows.find((r) => r.kind === "answer")).toMatchObject({ text: UNSURE_APPROVAL.en, private: false, tool: null });
    expect(rows.find((r) => r.kind === "answer")!.meta).toEqual({
      stop_reason: "answered",
      tool_calls: 0,
      duration_ms: expect.any(Number),
      cost_usd: null,
      chars: UNSURE_APPROVAL.en.length,
    });
    expect(JSON.stringify(t.cloudRows)).not.toMatch(/unsure|"average"|recognition/);
  });
});

/** A clock the test moves by hand. */
function clock(start = "2026-12-15T12:00:00.000Z") {
  let at = Date.parse(start);
  return { now: () => new Date(at), advance: (ms: number) => (at += ms) };
}

describe("voice approval: an unsure approval with nothing really waiting says what main says", () => {
  it("voice approval: an unsure approval with nothing pending says nothing is waiting, not that a draft waits", async () => {
    const t = testBrain({ ollama: [{ content: "It is 5 pm." }] });
    await t.chat("what time is it", { voice: "continue" });
    const turn = await t.chat("send it", { voice: "continue", recognition: UNSURE });
    expect(turn.finished?.answer).toBe(NOTHING_TO_APPROVE);
    expect(t.sent).toEqual([]);
    expect(t.logs).toEqual([]);
  });

  it("voice approval: an unsure approval as the first turn says nothing is waiting", async () => {
    const t = testBrain();
    const turn = await t.chat("send it", { voice: "new", recognition: UNSURE });
    expect(turn.finished?.answer).toBe(NOTHING_TO_APPROVE);
    expect(t.ollama.requests).toHaveLength(0);
  });

  it("voice approval: an unsure approval after a reply with two drafts gives the two-drafts line and approves nothing", async () => {
    const t = testBrain({
      ollama: [
        {
          toolCalls: [
            { name: "mail_send", arguments: { to: "ali@example.com", text: "on my way" } },
            { name: "mail_send", arguments: { to: "sara@example.com", text: "on my way" } },
          ],
        },
        { content: "Two drafts." },
      ],
    });
    await t.chat("tell Ali and Sara I'm on my way", { voice: "continue" });
    expect(await pending(t)).toHaveLength(2);
    const turn = await t.chat("send it", { voice: "continue", recognition: UNSURE });
    expect(turn.finished?.answer).toBe("My last reply made 2 drafts, so I can't tell which one you mean. Approve them in your approvals.");
    expect(t.sent).toEqual([]);
    expect(await pending(t)).toHaveLength(2);
    expect(t.logs).toEqual([]);
  });

  it("voice approval: an unsure approval of a draft older than the window gives the too-old line and approves nothing", async () => {
    const c = clock();
    const t = testBrain({ ollama: [...draftReply], now: c.now });
    await t.chat("tell Ali I'm on my way", { voice: "continue" });
    c.advance(6 * 60_000);
    const turn = await t.chat("send it", { voice: "continue", recognition: UNSURE });
    expect(turn.finished?.answer).toBe("That draft is more than 5 minutes old, so I didn't send it. Approve it in your approvals, or ask me again.");
    expect(t.sent).toEqual([]);
    expect(await pending(t)).toHaveLength(1);
    expect(t.logs).toEqual([]);
  });

  it("voice approval: an unsure approval of a draft already cancelled says nothing is waiting", async () => {
    const t = testBrain({ ollama: [...draftReply] });
    const first = await t.chat("tell Ali I'm on my way", { voice: "continue" });
    expect((await t.call("POST", `/v1/drafts/${first.drafts[0]!.id}/cancel`, {})).status).toBe(200);
    const turn = await t.chat("send it", { voice: "continue", recognition: UNSURE });
    expect(turn.finished?.answer).toBe(NOTHING_TO_APPROVE);
    expect(t.sent).toEqual([]);
    expect(t.logs).toEqual([]);
  });

  it("safety: an unsure approval that found nothing waiting is not skipped by the next approval", async () => {
    const t = testBrain({ ollama: [...draftReply] });
    const first = await t.chat("tell Ali I'm on my way", { voice: "continue" });
    expect((await t.call("POST", `/v1/drafts/${first.drafts[0]!.id}/cancel`, {})).status).toBe(200);
    await t.chat("send it", { voice: "continue", recognition: UNSURE });
    const turn = await t.chat("approved", { voice: "continue" });
    expect(turn.finished?.answer).toBe(NOTHING_TO_APPROVE);
    expect(t.sent).toEqual([]);
  });
});

describe("voice approval: unsure, whatever the route, at any time", () => {
  it("voice approval: an unsure 'ask Claude, send it' is refused before Claude runs", async () => {
    const t = testBrain({ ollama: [...draftReply], claude: [{ answer: "Sent!" }] });
    await t.chat("tell Ali I'm on my way", { voice: "continue" });
    const turn = await t.chat("ask Claude, send it", { voice: "continue", recognition: UNSURE });
    expect(t.claude.runs).toHaveLength(0);
    expect(turn.finished?.answer).toBe(UNSURE_APPROVAL.en);
    expect(t.sent).toEqual([]);
    expect(await pending(t)).toHaveLength(1);
  });

  it("voice approval: a refusal then a clear approval after the 5-minute window approves nothing", async () => {
    const c = clock();
    const t = testBrain({ ollama: [...draftReply], now: c.now });
    await t.chat("tell Ali I'm on my way", { voice: "continue" });
    c.advance(60_000);
    const refused = await t.chat("send it", { voice: "continue", recognition: UNSURE });
    expect(refused.finished?.answer).toBe(UNSURE_APPROVAL.en);
    c.advance(5 * 60_000);
    const late = await t.chat("approved", { voice: "continue", recognition: SURE });
    expect(late.finished?.answer).toBe("That draft is more than 5 minutes old, so I didn't send it. Approve it in your approvals, or ask me again.");
    expect(t.sent).toEqual([]);
    expect(await pending(t)).toHaveLength(1);
  });

  it("voice approval: a refusal while a draft-making turn is still running approves nothing", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const t = testBrain({ ollama: [{ content: "Hi." }, draftReply[0]!, { content: "Say approved to send it.", wait: held }] });
    await t.chat("hello", { voice: "continue" });
    const running = t.chat("tell Ali I'm on my way", { voice: "continue" });
    for (let i = 0; i < 200 && (await pending(t)).length === 0; i += 1) await new Promise((r) => setTimeout(r, 5));
    expect(await pending(t)).toHaveLength(1);
    // The draft-making turn has not finished, so it is not "the answer right before": nothing to approve, as on main.
    const turn = await t.chat("send it", { voice: "continue", recognition: UNSURE });
    expect(turn.finished?.answer).toBe(NOTHING_TO_APPROVE);
    release();
    await running;
    expect(t.sent).toEqual([]);
    expect(await pending(t)).toHaveLength(1);
  });

  it("voice approval: after a brain restart, a clear approval says it cannot match the refusal and approves nothing", async () => {
    const c = clock();
    const t = testBrain({ ollama: [...draftReply], now: c.now });
    const first = await t.chat("tell Ali I'm on my way", { voice: "continue" });
    await t.chat("send it", { voice: "continue", recognition: UNSURE });
    c.advance(1_000);
    const restarted = testBrain({ store: t.store, now: c.now });
    const turn = await restarted.chat("approved", { voice: "continue", recognition: SURE });
    expect(turn.finished?.conversationId).toBe(first.finished?.conversationId);
    expect(turn.finished?.answer).toBe(RESTARTED_SINCE_REFUSAL.en);
    expect(restarted.sent).toEqual([]);
    expect(await pending(restarted)).toHaveLength(1);
  });

  it("voice approval: the restart line says, in each language, that I restarted, nothing was approved, and it still waits", () => {
    expect(RESTARTED_SINCE_REFUSAL).toEqual({
      en: "I restarted since I asked you to repeat it, so I can't match this to the draft. Nothing was approved. It's still waiting in your approvals.",
      tr: "Senden tekrar etmeni istedikten sonra yeniden başladım, bu yüzden bunu taslakla eşleştiremiyorum. Hiçbir şey onaylanmadı. Taslak onay listende bekliyor.",
      ar: "أُعيد تشغيلي بعد أن طلبت منك أن تعيدها، لذلك لا أستطيع ربط هذا بالمسودة. لم يُنفَّذ أي شيء. المسودة ما زالت في قائمة الموافقات.",
    });
  });

  it("voice approval: after a restart with the draft no longer pending, a clear approval says nothing is waiting", async () => {
    const c = clock();
    const t = testBrain({ ollama: [...draftReply], now: c.now });
    const first = await t.chat("tell Ali I'm on my way", { voice: "continue" });
    await t.chat("send it", { voice: "continue", recognition: UNSURE });
    expect((await t.call("POST", `/v1/drafts/${first.drafts[0]!.id}/cancel`, {})).status).toBe(200);
    c.advance(1_000);
    const restarted = testBrain({ store: t.store, now: c.now });
    const turn = await restarted.chat("approved", { voice: "continue", recognition: SURE });
    expect(turn.finished?.answer).toBe(NOTHING_TO_APPROVE);
    expect(restarted.sent).toEqual([]);
  });

  it("voice approval: with no restart, a clear 'approved' straight after an unsure refusal still approves", async () => {
    const t = testBrain({ ollama: [...draftReply] });
    const first = await t.chat("tell Ali I'm on my way", { voice: "continue" });
    await t.chat("send it", { voice: "continue", recognition: UNSURE });
    const turn = await t.chat("approved", { voice: "continue" });
    expect(turn.finished?.answer).toBe("Done: Mail to ali@example.com.");
    expect((await t.call("GET", `/v1/drafts/${first.drafts[0]!.id}`)).json.draft.status).toBe("executed");
  });
});

describe("safety: a model repeating the unsure line never opens a path to the draft", () => {
  it("safety: a typed 'onayla' the model answers with the Turkish unsure line is not skipped, so the next clear approval approves nothing", async () => {
    const t = testBrain({ ollama: [...draftReply, { content: UNSURE_APPROVAL.tr }] });
    const first = await t.chat("Ali'ye yoldayım de", { voice: "continue" });
    const conversationId = first.finished!.conversationId;
    expect((await t.chat("evet onayla", { voice: "continue", recognition: UNSURE })).finished?.answer).toBe(UNSURE_APPROVAL.tr);
    const typed = await t.chat("onayla", { conversationId });
    expect(typed.finished?.answer).toBe(UNSURE_APPROVAL.tr);
    const turn = await t.chat("onayla", { voice: "continue", recognition: SURE });
    expect(turn.finished?.conversationId).toBe(conversationId);
    // No restart happened, so main's line, not the restart line.
    expect(turn.finished?.answer).toBe(NOTHING_TO_APPROVE);
    expect(t.sent).toEqual([]);
    expect(await pending(t)).toHaveLength(1);
  });

  it("safety: a typed 'approved' the model answers with the English unsure line, with draft news present, is not skipped", async () => {
    const t = testBrain({
      ollama: [
        { toolCalls: [{ name: "dummy_add_note", arguments: { text: "milk" } }] },
        { content: "Say approved to add it." },
        ...draftReply,
        { content: UNSURE_APPROVAL.en },
      ],
    });
    const note = await t.chat("note milk", { voice: "continue" });
    const conversationId = note.finished!.conversationId;
    const mail = await t.chat("tell Ali I'm on my way", { voice: "continue" });
    expect((await t.chat("send it", { voice: "continue", recognition: UNSURE })).finished?.answer).toBe(UNSURE_APPROVAL.en);
    // A decided draft since the last turn: the next model turn gets the news note, which turns off the claim correction.
    expect((await t.call("POST", `/v1/drafts/${note.drafts[0]!.id}/cancel`, {})).status).toBe(200);
    const typed = await t.chat("approved", { conversationId });
    expect(JSON.stringify(t.ollama.requests.at(-1)?.messages.at(-1))).toContain("was cancelled by Majed");
    expect(typed.finished?.answer).toBe(UNSURE_APPROVAL.en);
    await t.chat("approved", { voice: "continue", recognition: SURE });
    expect(t.sent).toEqual([]);
    expect((await t.call("GET", `/v1/drafts/${mail.drafts[0]!.id}`)).json.draft.status).toBe("pending");
  });

  it("safety: a clear voice 'ask Claude, approved' that Claude answers with the English unsure line is not skipped", async () => {
    const t = testBrain({ ollama: [...draftReply], claude: [{ answer: UNSURE_APPROVAL.en }] });
    await t.chat("tell Ali I'm on my way", { voice: "continue" });
    expect((await t.chat("send it", { voice: "continue", recognition: UNSURE })).finished?.answer).toBe(UNSURE_APPROVAL.en);
    const viaClaude = await t.chat("ask Claude, approved", { voice: "continue", recognition: SURE });
    expect(t.claude.runs).toHaveLength(1);
    expect(viaClaude.finished?.answer).toBe(UNSURE_APPROVAL.en);
    await t.chat("approved", { voice: "continue", recognition: SURE });
    expect(t.sent).toEqual([]);
    expect(await pending(t)).toHaveLength(1);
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
