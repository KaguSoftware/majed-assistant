import { createDummyPackage, defineDraftTool } from "@assistant/mcp-server";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  ApiErrorSchema,
  ConversationResponseSchema,
  DraftListResponseSchema,
  DraftResponseSchema,
  StatusResponseSchema,
} from "./api.js";
import { ADMIN_TOKEN, OWNER, testBrain } from "./testing/fakes.js";

describe("brain api: end to end with the dummy tool", () => {
  it("dummy tool: read, draft, approve and run through the HTTP API on Qwen", async () => {
    const t = testBrain({
      ollama: [
        // Turn 1: read the notebook.
        { toolCalls: [{ name: "dummy_list_notes", arguments: {} }] },
        { content: "Your notebook is empty." },
        // Turn 2: draft a note.
        { toolCalls: [{ name: "dummy_add_note", arguments: { text: "buy milk" } }] },
        { content: "I drafted the note. It is waiting for your approval." },
        // Turn 3: read again.
        { toolCalls: [{ name: "dummy_list_notes", arguments: {} }] },
        { content: "You have one note: buy milk." },
      ],
    });

    // 1. Read.
    const read = await t.chat("what's in my dummy notebook?");
    expect(read.events.map((e) => e.type)).toEqual(["turn.started", "tool.call", "text.delta", "turn.finished"]);
    expect(read.finished).toMatchObject({ model: "qwen", answer: "Your notebook is empty.", stopReason: "answered", toolCalls: 1 });
    const conversationId = read.finished?.conversationId;

    // 2. Draft: the note is not added yet.
    const drafted = await t.chat("add a note: buy milk", { conversationId: conversationId! });
    expect(drafted.events.map((e) => e.type)).toEqual([
      "turn.started",
      "draft.created",
      "tool.call",
      "text.delta",
      "turn.finished",
    ]);
    const draft = drafted.drafts[0]!;
    expect(draft).toMatchObject({ tool: "dummy_add_note", status: "pending", payload: { text: "buy milk" } });
    expect(t.notes).toEqual([]);

    // 3. The draft is in the approvals inbox.
    const inbox = await t.call("GET", "/v1/drafts?status=pending");
    expect(DraftListResponseSchema.parse(inbox.json).drafts.map((d) => d.id)).toEqual([draft.id]);

    // 4. Approve: now it runs.
    const approved = await t.call("POST", `/v1/drafts/${draft.id}/approve`, { payloadHash: draft.payloadHash });
    expect(approved.status).toBe(200);
    expect(DraftResponseSchema.parse(approved.json).draft).toMatchObject({
      status: "executed",
      result: { note: { id: 1, text: "buy milk" } },
      decidedBy: OWNER.userId,
    });
    expect(t.notes).toEqual([{ id: 1, text: "buy milk" }]);

    // 5. Read again: the model sees the new note.
    const after = await t.chat("what's in it now?", { conversationId: conversationId! });
    expect(after.finished?.answer).toBe("You have one note: buy milk.");
    const toolResult = t.ollama.requests.at(-1)?.messages.find((m) => m.role === "tool");
    expect(toolResult?.content).toBe('{"notes":[{"id":1,"text":"buy milk"}]}');
    expect((await t.call("GET", "/v1/drafts?status=pending")).json.drafts).toEqual([]);
  });

  it("dummy tool: read, draft, approve and run through Claude Code and the MCP endpoint", async () => {
    const t = testBrain({
      claude: [
        {
          calls: [{ name: "dummy_list_notes" }, { name: "dummy_add_note", arguments: { text: "call Parsa" } }],
          answer: "Drafted. It is waiting for your approval.",
          costUsd: 0.02,
        },
      ],
    });
    const turn = await t.chat("ask Claude to add a note: call Parsa");
    expect(turn.events.map((e) => e.type)).toEqual([
      "turn.started",
      "tool.call",
      "draft.created",
      "tool.call",
      "text.delta",
      "turn.finished",
    ]);
    expect(turn.events[0]).toMatchObject({ model: "claude", reason: "asked" });
    expect(turn.finished).toMatchObject({ model: "claude", stopReason: "answered", toolCalls: 2, costUsd: 0.02 });
    expect(t.claude.runs[0]?.prompt).toBe("to add a note: call Parsa");
    expect(t.claude.listed[0]).toEqual(["dummy_list_notes", "dummy_add_note", "mail_read_inbox", "mail_send"]);
    expect(t.notes).toEqual([]);

    const draft = turn.drafts[0]!;
    expect(draft.createdBy.model).toBe("claude");
    await t.call("POST", `/v1/drafts/${draft.id}/approve`, { payloadHash: draft.payloadHash });
    expect(t.notes).toEqual([{ id: 1, text: "call Parsa" }]);
  });
});

describe("brain api: chat", () => {
  it("chat: every answer names the model that wrote it", async () => {
    const t = testBrain({ ollama: [{ content: "hi" }], claude: [{ answer: "hello" }] });
    expect((await t.chat("hello")).finished?.model).toBe("qwen");
    expect((await t.chat("ask Claude hello")).finished?.model).toBe("claude");
  });

  it("chat: keeps the conversation going with earlier turns as context", async () => {
    const t = testBrain({ ollama: [{ content: "Nothing on Thursday." }, { content: "Friday is free too." }] });
    const first = await t.chat("what's on Thursday?");
    await t.chat("and Friday?", { conversationId: first.finished!.conversationId });
    expect(t.ollama.requests[1]?.messages.map((m) => m.content)).toEqual([
      "You are a test assistant.\n\nYou are talking with Majed.",
      "what's on Thursday?",
      "Nothing on Thursday.",
      expect.stringMatching(/^and Friday\?\n\n\[Note from the assistant's clock, not written by the user\. Right now it is [^\]]*\]\n\n\/no_think$/),
    ]);
  });

  it("chat: after a draft is approved, the next turn tells the model it ran", async () => {
    const t = testBrain({
      ollama: [
        { toolCalls: [{ name: "dummy_add_note", arguments: { text: "call Parsa" } }] },
        { content: "Drafted. It is waiting for your approval." },
        { content: "It has one note now." },
        { content: "Nothing new." },
      ],
    });
    const first = await t.chat("add a note: call Parsa");
    const conversationId = first.finished!.conversationId;
    const draft = first.drafts[0]!;
    await t.call("POST", `/v1/drafts/${draft.id}/approve`, { payloadHash: draft.payloadHash });

    await t.chat("what's in the notebook now?", { conversationId });
    const sent = t.ollama.requests[2]?.messages.at(-1)?.content ?? "";
    expect(sent).toContain('The draft "Add a note to the dummy notebook" was approved and has run.');
    // Order: the note about drafts, then what Majed wrote, then the clock note.
    expect(sent).toMatch(/has run\.[\s\S]*\n\nwhat's in the notebook now\?\n\n\[Note from the assistant's clock[^\]]*\]\n\n\/no_think$/);
    // The note makes the prompt longer, but a short question is still a quick lookup.
    expect(sent.length).toBeGreaterThan(280);
    expect(t.ollama.requests[2]?.think).toBe(false);

    // Told once, not on every later turn, and never stored as part of what Majed wrote.
    await t.chat("anything else?", { conversationId });
    // Only the clock note is added to the question: no note about drafts.
    expect(t.ollama.requests[3]?.messages.at(-1)?.content).toMatch(/^anything else\?\n\n\[Note from the assistant's clock[^\]]*\]\n\n\/no_think$/);
    expect(t.store.turns(conversationId).map((turn) => turn.request)).toEqual([
      "add a note: call Parsa",
      "what's in the notebook now?",
      "anything else?",
    ]);
  });

  it("chat: a cancelled or failed draft is reported to the model on the next turn", async () => {
    const failing = defineDraftTool({
      name: "flaky_send",
      description: "A send that always fails, for tests.",
      audience: "admin",
      privacy: "standard",
      input: z.object({ text: z.string() }),
      payload: z.object({ text: z.string() }),
      result: z.object({ ok: z.literal(true) }),
      prepare: async (input) => input,
      preview: () => ({ title: "Send the thing", body: "" }),
      execute: async () => {
        throw new Error("server said no");
      },
    });
    const t = testBrain({
      packages: [createDummyPackage(), { name: "flaky", tools: [failing] }],
      ollama: [
        {
          toolCalls: [
            { name: "dummy_add_note", arguments: { text: "a" } },
            { name: "flaky_send", arguments: { text: "b" } },
          ],
        },
        { content: "Two drafts are waiting." },
        { content: "ok" },
      ],
    });
    const first = await t.chat("do both");
    const [note, send] = first.drafts;
    await t.call("POST", `/v1/drafts/${note!.id}/cancel`, { reason: "not needed" });
    await t.call("POST", `/v1/drafts/${send!.id}/approve`, { payloadHash: send!.payloadHash });

    await t.chat("what happened?", { conversationId: first.finished!.conversationId });
    const sent = t.ollama.requests[2]?.messages.at(-1)?.content ?? "";
    expect(sent).toContain('The draft "Add a note to the dummy notebook" was cancelled by Majed.');
    expect(sent).toContain('The draft "Send the thing" was approved but failed. Majed can see why in the approvals inbox.');
    // The error text itself is not passed to the model.
    expect(sent).not.toContain("server said no");
  });

  it("chat: draft titles in the note to the model have secrets stripped", async () => {
    const t = testBrain({
      ollama: [
        { toolCalls: [{ name: "dummy_add_note", arguments: { text: "token ghp_abcdefghijklmnopqrstuvwxyz0123456789" } }] },
        { content: "Drafted." },
        { content: "ok" },
      ],
      packages: [
        {
          name: "dummy",
          tools: [
            defineDraftTool({
              name: "dummy_add_note",
              description: "Adds a note, titled with its text, for tests.",
              audience: "admin",
              privacy: "standard",
              input: z.object({ text: z.string() }),
              payload: z.object({ text: z.string() }),
              result: z.object({ ok: z.literal(true) }),
              prepare: async (input) => input,
              preview: (payload) => ({ title: `Note: ${payload.text}`, body: payload.text }),
              execute: async () => ({ ok: true as const }),
            }),
          ],
        },
      ],
    });
    const first = await t.chat("add it");
    const draft = first.drafts[0]!;
    await t.call("POST", `/v1/drafts/${draft.id}/approve`, { payloadHash: draft.payloadHash });
    await t.chat("done?", { conversationId: first.finished!.conversationId });
    const sent = t.ollama.requests[2]?.messages.at(-1)?.content ?? "";
    expect(sent).toContain("[REDACTED github-token]");
    expect(sent).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123456789");
  });

  it("chat: Claude's prompt labels another admin's messages as theirs, not Majed's", async () => {
    const t = testBrain({ claude: [{ answer: "one" }, { answer: "two" }] });
    const first = await t.chat("ask Claude hello", { token: ADMIN_TOKEN });
    await t.chat("ask Claude and again", { token: ADMIN_TOKEN, conversationId: first.finished!.conversationId });
    expect(t.claude.runs[0]?.prompt).toBe("Message from another Kagu OS admin, not Majed:\nhello");
    expect(t.claude.runs[1]?.prompt).toContain("Admin: ask Claude hello");
    expect(t.claude.runs[1]?.prompt).not.toMatch(/^Majed:/m);
    expect(t.claude.runs[1]?.prompt).not.toContain("Majed's new message");
  });

  it("chat: a draft decided in another conversation is not mentioned", async () => {
    const t = testBrain({
      ollama: [
        { toolCalls: [{ name: "dummy_add_note", arguments: { text: "a" } }] },
        { content: "Drafted." },
        { content: "hello" },
        { content: "hello again" },
      ],
    });
    const drafting = await t.chat("add a note");
    const other = await t.chat("hi");
    const draft = drafting.drafts[0]!;
    await t.call("POST", `/v1/drafts/${draft.id}/approve`, { payloadHash: draft.payloadHash });
    await t.chat("hi again", { conversationId: other.finished!.conversationId });
    // Only the clock note is added to the question: no note about the other conversation's draft.
    expect(t.ollama.requests[3]?.messages.at(-1)?.content).toMatch(/^hi again\n\n\[Note from the assistant's clock[^\]]*\]\n\n\/no_think$/);
  });

  it("chat: the model is told whether it is talking with Majed or another admin", async () => {
    const t = testBrain({ ollama: [{ content: "hi" }, { content: "hi" }], claude: [{ answer: "hi" }] });
    await t.chat("hello");
    await t.chat("hello", { token: ADMIN_TOKEN });
    await t.chat("ask Claude hello");
    const system = (n: number) => t.ollama.requests[n]?.messages[0]?.content ?? "";
    expect(system(0)).toContain("You are talking with Majed.");
    expect(system(1)).toContain("You are talking with another Kagu OS admin, not Majed.");
    expect(system(1)).not.toContain("You are talking with Majed.");
    expect(t.claude.runs[0]?.systemPrompt).toContain("You are talking with Majed.");
  });

  it("chat: the model is told today's date and time in Istanbul, so it doesn't write dates in its training year", async () => {
    // 6 December 2026, 09:34 UTC is 12:34 in Istanbul.
    const t = testBrain({
      now: () => new Date("2026-12-06T09:34:00Z"),
      ollama: [{ content: "hi" }],
      claude: [{ answer: "hi" }],
    });
    await t.chat("delete my events this week");
    await t.chat("ask Claude delete my events this week");
    const qwenTurn = t.ollama.requests[0]?.messages.at(-1);
    expect(qwenTurn?.role).toBe("user");
    expect(qwenTurn?.content).toContain("Sunday, 6 December 2026");
    expect(qwenTurn?.content).toContain("12:34");
    expect(qwenTurn?.content).toContain("Europe/Istanbul");
    // What Majed wrote comes first and the note after it, so the model answers in the language he wrote in.
    expect(qwenTurn?.content.startsWith("delete my events this week\n\n[Note from the assistant's clock")).toBe(true);
    expect(t.claude.runs[0]?.systemPrompt).toContain("Sunday, 6 December 2026");
  });

  it("chat: Qwen's system prompt is identical from one minute to the next, so Ollama does not re-read the prompt and tool list every turn", async () => {
    let clock = new Date("2026-12-06T09:34:00Z");
    const t = testBrain({ now: () => clock, ollama: [{ content: "one" }, { content: "two" }] });
    await t.chat("first question");
    clock = new Date("2026-12-06T09:47:00Z");
    await t.chat("second question");
    const system = (n: number) => t.ollama.requests[n]?.messages[0];
    expect(system(0)?.role).toBe("system");
    expect(system(0)?.content).not.toContain("2026");
    expect(system(1)).toEqual(system(0));
    expect(t.ollama.requests[1]?.messages.at(-1)?.content).toContain("12:47");
  });

  it("chat: the clock note goes to the model only; the saved request is exactly what Majed wrote", async () => {
    const t = testBrain({ now: () => new Date("2026-12-06T09:34:00Z"), ollama: [{ content: "one" }, { content: "two" }] });
    const first = await t.chat("first question");
    const id = first.finished!.conversationId;
    await t.chat("second question", { conversationId: id });
    const saved = ConversationResponseSchema.parse((await t.call("GET", `/v1/conversations/${id}`)).json);
    expect(saved.turns.map((turn) => turn.request)).toEqual(["first question", "second question"]);
    // The earlier turn is replayed to the model as Majed wrote it, without an old clock note.
    const replayed = t.ollama.requests[1]?.messages.filter((m) => m.role === "user").map((m) => m.content);
    expect(replayed?.[0]).toBe("first question");
  });

  it("warm-up: reads exactly the system prompt and tools a real turn sends, and asks for one token", async () => {
    const t = testBrain({ ollama: [{}, { content: "hi" }] });
    expect(await t.brain.warmUp()).toBe(true);
    await t.chat("hello");
    const [warm, real] = t.ollama.requests;
    expect(warm?.messages[0]).toEqual(real?.messages[0]);
    expect(warm?.tools).toEqual(real?.tools);
    expect(warm?.tools?.length).toBeGreaterThan(0);
    expect(warm?.numCtx).toBe(real?.numCtx);
    expect(warm?.maxTokens).toBe(1);
  });

  it("warm-up: the start-up preload skips the load when the memory check says the Mac cannot hold the model", async () => {
    const t = testBrain({
      ollama: [{}],
      memoryCheck: async () => ({ ok: false, summary: "not enough memory", tighter: "gpu", message: "Not enough memory to load it now." }),
    });
    expect(await t.brain.preload()).toBe(false);
    expect(t.ollama.requests).toHaveLength(0);
  });

  it("warm-up: when Ollama is down it reports false and does not throw, so the brain still starts", async () => {
    const t = testBrain({ ollama: [] });
    expect(await t.brain.warmUp()).toBe(false);
  });

  it("chat: when Ollama is down the turn ends with a plain explanation", async () => {
    const t = testBrain({ ollama: [] });
    const turn = await t.chat("hello");
    expect(turn.finished).toMatchObject({ stopReason: "error", model: "qwen" });
    expect(turn.finished?.answer).toContain("Something went wrong");
  });

  it("chat: an empty or oversized message is refused with invalid_request", async () => {
    const t = testBrain();
    for (const message of ["", "   ", "x".repeat(20_001)]) {
      const { response } = await t.chat(message);
      expect(response.status).toBe(400);
      expect(ApiErrorSchema.parse(await response.json()).error.code).toBe("invalid_request");
    }
  });

  it("chat: a conversation cannot be continued by a different user", async () => {
    const t = testBrain({ ollama: [{ content: "hi" }] });
    const mine = await t.chat("hello");
    const { response } = await t.chat("let me in", { conversationId: mine.finished!.conversationId, token: ADMIN_TOKEN });
    expect(response.status).toBe(403);
  });

  it("conversations: returns the turns to their owner and hides them from others", async () => {
    const t = testBrain({ ollama: [{ content: "hi there" }] });
    const turn = await t.chat("hello");
    const id = turn.finished!.conversationId;
    const mine = await t.call("GET", `/v1/conversations/${id}`);
    expect(ConversationResponseSchema.parse(mine.json).turns).toMatchObject([
      { request: "hello", answer: "hi there", model: "qwen", stopReason: "answered" },
    ]);
    expect((await t.call("GET", `/v1/conversations/${id}`, undefined, ADMIN_TOKEN)).status).toBe(404);
  });

  it("feedback: a thumbs up or down is saved for the caller's own turn only", async () => {
    const t = testBrain({ ollama: [{ content: "hi" }] });
    const turn = await t.chat("hello");
    const path = `/v1/turns/${turn.finished!.turnId}/feedback`;
    expect((await t.call("POST", path, { rating: "down", note: "too long" })).json).toEqual({ ok: true });
    expect((await t.call("POST", path, { rating: "sideways" })).status).toBe(400);
    expect((await t.call("POST", path, { rating: "up" }, ADMIN_TOKEN)).status).toBe(404);
    expect(t.cloudRows.filter((r) => r.kind === "feedback").map((r) => [r.meta["rating"], r.text])).toEqual([
      ["down", "too long"],
    ]);
  });
});

describe("brain api: who may call", () => {
  it("auth: a request with no token is refused", async () => {
    const t = testBrain();
    for (const path of ["/v1/status", "/v1/drafts", "/v1/conversations/x"]) {
      const response = await t.api.request(path);
      expect(response.status, path).toBe(401);
    }
    expect((await t.api.request("/v1/chat", { method: "POST", body: "{}" })).status).toBe(401);
  });

  it("auth: a wrong token is refused", async () => {
    const t = testBrain();
    expect((await t.call("GET", "/v1/status", undefined, "wrong-token")).status).toBe(401);
  });

  it("auth: /health answers without a token and says nothing else", async () => {
    const t = testBrain();
    const response = await t.api.request("/health");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
  });

  it("auth: another admin cannot list, read, approve, edit or cancel drafts", async () => {
    const t = testBrain({ ollama: [{ toolCalls: [{ name: "dummy_add_note", arguments: { text: "x" } }] }, { content: "ok" }] });
    const draft = (await t.chat("add note")).drafts[0]!;
    const asAdmin = (method: string, path: string, body?: unknown) => t.call(method, path, body, ADMIN_TOKEN);
    expect((await asAdmin("GET", "/v1/drafts")).status).toBe(403);
    expect((await asAdmin("GET", `/v1/drafts/${draft.id}`)).status).toBe(403);
    expect((await asAdmin("POST", `/v1/drafts/${draft.id}/approve`, { payloadHash: draft.payloadHash })).status).toBe(403);
    expect((await asAdmin("POST", `/v1/drafts/${draft.id}/edit`, { payload: { text: "y" } })).status).toBe(403);
    expect((await asAdmin("POST", `/v1/drafts/${draft.id}/cancel`, {})).status).toBe(403);
    expect(t.notes).toEqual([]);
  });

  it("auth: another admin can chat but is only offered admin tools", async () => {
    const t = testBrain({ ollama: [{ content: "hi" }] });
    const turn = await t.chat("hello", { token: ADMIN_TOKEN });
    expect(turn.finished?.stopReason).toBe("answered");
    expect(t.ollama.requests[0]?.tools?.map((tool) => tool.function.name)).toEqual(["dummy_list_notes", "dummy_add_note"]);
  });
});

describe("brain api: drafts", () => {
  async function withDraft() {
    const t = testBrain({ ollama: [{ toolCalls: [{ name: "dummy_add_note", arguments: { text: "first" } }] }, { content: "ok" }] });
    const draft = (await t.chat("add note")).drafts[0]!;
    return { t, draft };
  }

  it("drafts: edit changes what will run and approval needs the new hash", async () => {
    const { t, draft } = await withDraft();
    const edited = await t.call("POST", `/v1/drafts/${draft.id}/edit`, { payload: { text: "second" } });
    expect(edited.json.draft).toMatchObject({ payload: { text: "second" }, originalPayload: { text: "first" }, status: "pending" });
    const stale = await t.call("POST", `/v1/drafts/${draft.id}/approve`, { payloadHash: draft.payloadHash });
    expect([stale.status, stale.json.error.code]).toEqual([409, "stale"]);
    expect(t.notes).toEqual([]);
    await t.call("POST", `/v1/drafts/${draft.id}/approve`, { payloadHash: edited.json.draft.payloadHash });
    expect(t.notes).toEqual([{ id: 1, text: "second" }]);
  });

  it("drafts: an edit that breaks the tool's schema is refused with 422", async () => {
    const { t, draft } = await withDraft();
    const bad = await t.call("POST", `/v1/drafts/${draft.id}/edit`, { payload: { text: "" } });
    expect([bad.status, bad.json.error.code]).toEqual([422, "invalid_payload"]);
  });

  it("drafts: cancel is final", async () => {
    const { t, draft } = await withDraft();
    const cancelled = await t.call("POST", `/v1/drafts/${draft.id}/cancel`, { reason: "changed my mind" });
    expect(cancelled.json.draft).toMatchObject({ status: "cancelled", cancelReason: "changed my mind" });
    const again = await t.call("POST", `/v1/drafts/${draft.id}/approve`, { payloadHash: draft.payloadHash });
    expect([again.status, again.json.error.code]).toEqual([409, "not_pending"]);
    expect(t.notes).toEqual([]);
  });

  it("drafts: approving without the payload hash is refused", async () => {
    const { t, draft } = await withDraft();
    expect((await t.call("POST", `/v1/drafts/${draft.id}/approve`, {})).status).toBe(400);
    expect(t.notes).toEqual([]);
  });

  it("drafts: an unknown id is 404", async () => {
    const { t } = await withDraft();
    const missing = "00000000-0000-4000-8000-000000000000";
    expect((await t.call("GET", `/v1/drafts/${missing}`)).status).toBe(404);
    expect((await t.call("POST", `/v1/drafts/${missing}/approve`, { payloadHash: "0".repeat(64) })).status).toBe(404);
  });

  it("drafts: edits, approvals and rejections are kept locally for later training pairs", async () => {
    const { t, draft } = await withDraft();
    await t.call("POST", `/v1/drafts/${draft.id}/edit`, { payload: { text: "second" } });
    await t.call("POST", `/v1/drafts/${draft.id}/cancel`, {});
    expect(t.cloudRows.filter((r) => r.kind.startsWith("draft_")).map((r) => r.kind)).toEqual([
      "draft_created",
      "draft_edited",
      "draft_cancelled",
    ]);
  });
});

describe("brain api: status", () => {
  it("status: shows the caller's role, tools, Claude usage and pending drafts", async () => {
    const t = testBrain({ claude: [{ answer: "hi", costUsd: 0.25 }] });
    await t.chat("ask Claude hi");
    const owner = StatusResponseSchema.parse((await t.call("GET", "/v1/status")).json);
    expect(owner).toMatchObject({
      apiVersion: 1,
      contractVersion: 1,
      role: "owner",
      claude: { allowed: true, runs: 1, maxRuns: 50, costUsd: 0.25, maxUsd: 5 },
      health: null,
      pendingDrafts: 0,
    });
    expect(owner.tools).toContainEqual({ name: "mail_send", kind: "draft" });

    const admin = StatusResponseSchema.parse((await t.call("GET", "/v1/status", undefined, ADMIN_TOKEN)).json);
    expect(admin.role).toBe("admin");
    expect(admin.pendingDrafts).toBeNull();
    expect(admin.tools.map((tool) => tool.name)).toEqual(["dummy_list_notes", "dummy_add_note"]);
  });

  it("status: another admin does not see the health lines of Majed's private sources, only the shared ones", async () => {
    const t = testBrain();
    t.brain.health = {
      checkedAt: "2026-12-07T05:00:00.000Z",
      checks: [
        { name: "node", status: "ok", detail: "v24" },
        { name: "mail: token (personal)", status: "fail", detail: "token expired for majed@example.com" },
        { name: "dummy: notes", status: "ok", detail: "readable" },
      ],
    };
    const admin = StatusResponseSchema.parse((await t.call("GET", "/v1/status", undefined, ADMIN_TOKEN)).json);
    expect(admin.health?.checks.map((c) => c.name)).toEqual(["node", "dummy: notes"]);
    const owner = StatusResponseSchema.parse((await t.call("GET", "/v1/status")).json);
    expect(owner.health?.checks.map((c) => c.name)).toEqual(["node", "mail: token (personal)", "dummy: notes"]);
  });

  it("api: an unknown route is a JSON 404", async () => {
    const t = testBrain();
    const missing = await t.call("GET", "/v1/nope");
    expect([missing.status, missing.json.error.code]).toEqual([404, "not_found"]);
  });
});
