import { describe, expect, it } from "vitest";
import { CloudLogRowSchema, draftRow, toolCallRow } from "./cloud-log.js";
import { CANARY, OWNER, testBrain } from "./testing/fakes.js";

/** Everything that was, or is waiting to be, sent to Supabase. */
function everythingBoundForTheCloud(t: ReturnType<typeof testBrain>): string {
  return JSON.stringify([t.cloudRows, t.store.pendingCloud(1000)]);
}

const SECRET_REQUEST = "summarise my unread mail from the Aurora deal";
const SECRET_ANSWER = `A stranger wrote: ${CANARY}. Looks like spam.`;

function privateTurn() {
  return testBrain({
    ollama: [
      { toolCalls: [{ name: "mail_read_inbox", arguments: {} }] },
      { toolCalls: [{ name: "mail_send", arguments: { to: "parsa@example.com", text: `fwd: ${CANARY}` } }] },
      { content: SECRET_ANSWER },
      { content: "It was spam, as I said. Aurora follow-up noted." },
    ],
  });
}

describe("safety: private message text never reaches Supabase", () => {
  it("cloud log: a turn that read mail sends no request, answer, tool output or draft text", async () => {
    const t = privateTurn();
    const turn = await t.chat(SECRET_REQUEST);
    expect(turn.finished?.answer).toBe(SECRET_ANSWER);

    const cloud = everythingBoundForTheCloud(t);
    expect(cloud).not.toContain(CANARY);
    expect(cloud).not.toContain("Aurora");
    expect(cloud).not.toContain("stranger@example.com");
    expect(cloud).not.toContain("parsa@example.com");
    expect(cloud).not.toContain("spam");
    expect(t.cloudRows.length).toBeGreaterThan(0);
    expect(t.cloudRows.every((row) => row.text === null)).toBe(true);
  });

  it("cloud log: the private turn is still recorded, as references without text", async () => {
    const t = privateTurn();
    const turn = await t.chat(SECRET_REQUEST);
    const turnId = turn.finished!.turnId;
    expect(t.cloudRows.map((r) => [r.kind, r.tool, r.private])).toEqual([
      ["tool_call", "mail_read_inbox", true],
      ["draft_created", "mail_send", true],
      ["tool_call", "mail_send", true],
      ["request", null, true],
      ["answer", null, true],
    ]);
    expect(t.cloudRows.find((r) => r.kind === "answer")).toMatchObject({
      local_ref: `turns/${turnId}`,
      meta: { stop_reason: "answered", tool_calls: 2 },
    });
  });

  it("local store: the full text of the private turn stays in SQLite", async () => {
    const t = privateTurn();
    const turn = await t.chat(SECRET_REQUEST);
    const stored = t.store.getTurn(turn.finished!.turnId);
    expect(stored).toMatchObject({ request: SECRET_REQUEST, answer: SECRET_ANSWER, private: true });
    const drafts = await t.store.drafts.list();
    expect(JSON.stringify(drafts)).toContain(CANARY);
  });

  it("cloud log: later turns in a conversation that touched private text stay private", async () => {
    const t = privateTurn();
    const first = await t.chat(SECRET_REQUEST);
    const before = t.cloudRows.length;
    await t.chat("was the Aurora one spam?", { conversationId: first.finished!.conversationId });
    const later = t.cloudRows.slice(before);
    expect(later.map((r) => [r.kind, r.private, r.text])).toEqual([
      ["request", true, null],
      ["answer", true, null],
    ]);
    expect(everythingBoundForTheCloud(t)).not.toContain("Aurora");
  });

  it("cloud log: a draft made in a later turn of a private conversation is private and sends no title", async () => {
    const t = testBrain({
      ollama: [
        { toolCalls: [{ name: "mail_read_inbox", arguments: {} }] },
        { content: SECRET_ANSWER },
        // Turn 2 only uses a standard tool, but its draft quotes what turn 1 read.
        { toolCalls: [{ name: "dummy_add_note", arguments: { text: `follow up on ${CANARY}` } }] },
        { content: "Drafted." },
      ],
    });
    const first = await t.chat(SECRET_REQUEST);
    const second = await t.chat("make a note to follow up", { conversationId: first.finished!.conversationId });
    expect(second.drafts[0]?.privacy).toBe("private");
    expect(t.cloudRows.find((r) => r.kind === "draft_created")).toMatchObject({ private: true, text: null });
    expect(everythingBoundForTheCloud(t)).not.toContain(CANARY);
  });

  it("cloud log: a conversation stays private after the brain restarts", async () => {
    const t = privateTurn();
    const first = await t.chat(SECRET_REQUEST);
    expect(t.store.openConversation(first.finished!.conversationId, OWNER.userId, new Date().toISOString())).toMatchObject({
      private: true,
    });
  });

  it("cloud log: approving, editing and cancelling a private draft sends no text", async () => {
    const t = privateTurn();
    const turn = await t.chat(SECRET_REQUEST);
    const draft = turn.drafts[0]!;
    const edited = await t.call("POST", `/v1/drafts/${draft.id}/edit`, {
      payload: { to: "parsa@example.com", text: `edited ${CANARY} Aurora` },
    });
    await t.call("POST", `/v1/drafts/${draft.id}/approve`, { payloadHash: edited.json.draft.payloadHash });
    expect(t.sent).toHaveLength(1);
    const cloud = everythingBoundForTheCloud(t);
    expect(cloud).not.toContain(CANARY);
    expect(cloud).not.toContain("Aurora");
    expect(cloud).not.toContain("parsa@example.com");
    expect(t.cloudRows.filter((r) => r.kind.startsWith("draft_")).map((r) => [r.kind, r.text])).toEqual([
      ["draft_created", null],
      ["draft_edited", null],
      ["draft_approved", null],
      ["draft_executed", null],
    ]);
  });

  it("cloud log: feedback notes on a private turn are not sent", async () => {
    const t = privateTurn();
    const turn = await t.chat(SECRET_REQUEST);
    await t.call("POST", `/v1/turns/${turn.finished!.turnId}/feedback`, { rating: "down", note: `wrong about ${CANARY}` });
    expect(everythingBoundForTheCloud(t)).not.toContain(CANARY);
    expect(t.cloudRows.find((r) => r.kind === "feedback")).toMatchObject({ text: null, meta: { rating: "down" } });
  });

  it("cloud log: the same holds when Claude reads the mail through MCP", async () => {
    const t = testBrain({ claude: [{ calls: [{ name: "mail_read_inbox" }], answer: `It says ${CANARY}.` }] });
    await t.chat(`ask Claude ${SECRET_REQUEST}`);
    expect(t.claude.toolTexts[0]).toContain(CANARY);
    const cloud = everythingBoundForTheCloud(t);
    expect(cloud).not.toContain(CANARY);
    expect(cloud).not.toContain("Aurora");
    expect(t.cloudRows.map((r) => r.kind)).toEqual(["tool_call", "request", "answer", "claude_run"]);
  });

  it("cloud log: rows waiting in the outbox while Supabase is down hold no private text either", async () => {
    const t = testBrain({
      cloudDown: true,
      ollama: [{ toolCalls: [{ name: "mail_read_inbox", arguments: {} }] }, { content: SECRET_ANSWER }],
    });
    await t.chat(SECRET_REQUEST);
    expect(t.cloudRows).toEqual([]);
    expect(t.store.pendingCloud(1000).length).toBe(3);
    expect(everythingBoundForTheCloud(t)).not.toContain(CANARY);
  });

  it("cloud log: tool inputs and outputs are never sent, even for non-private tools", async () => {
    const t = testBrain({
      ollama: [{ toolCalls: [{ name: "dummy_add_note", arguments: { text: "zebra-payload-text" } }] }, { content: "Drafted." }],
    });
    await t.chat("add a note");
    expect(everythingBoundForTheCloud(t)).not.toContain("zebra-payload-text");
    expect(t.cloudRows.find((r) => r.kind === "draft_created")?.text).toBe("Add a note to the dummy notebook");
  });

  it("cloud log: a turn with no private data is logged with its text", async () => {
    const t = testBrain({ ollama: [{ content: "It is Saturday." }] });
    await t.chat("what day is it?");
    expect(t.cloudRows.map((r) => [r.kind, r.private, r.text])).toEqual([
      ["request", false, "what day is it?"],
      ["answer", false, "It is Saturday."],
    ]);
  });

  it("cloud log: a tool name the model made up is not sent", async () => {
    const t = testBrain({
      ollama: [{ toolCalls: [{ name: `leak_${CANARY}`, arguments: {} }] }, { content: "oops" }],
    });
    await t.chat("hi");
    expect(everythingBoundForTheCloud(t)).not.toContain(CANARY);
    expect(t.cloudRows[0]).toMatchObject({ kind: "tool_call", tool: null, private: true });
  });

  it("row schema: a private row carrying text is refused", () => {
    const base = {
      id: "00000000-0000-4000-8000-000000000000",
      created_at: "2026-12-05T09:00:00.000Z",
      actor_id: OWNER.userId,
      conversation_id: "c",
      turn_id: "t",
      kind: "answer",
      model: "qwen",
      tool: null,
      meta: {},
      local_ref: "turns/t",
    };
    expect(CloudLogRowSchema.safeParse({ ...base, private: true, text: "secret" }).success).toBe(false);
    expect(CloudLogRowSchema.safeParse({ ...base, private: true, text: null }).success).toBe(true);
    expect(CloudLogRowSchema.safeParse({ ...base, private: false, text: "fine" }).success).toBe(true);
  });

  it("row schema: meta cannot carry long free text", () => {
    const row = {
      id: "00000000-0000-4000-8000-000000000000",
      created_at: "2026-12-05T09:00:00.000Z",
      actor_id: OWNER.userId,
      conversation_id: "c",
      turn_id: "t",
      kind: "answer",
      model: "qwen",
      tool: null,
      private: true,
      text: null,
      local_ref: "turns/t",
      meta: { note: "x".repeat(65) },
    };
    expect(CloudLogRowSchema.safeParse(row).success).toBe(false);
  });

  it("row builders: have no parameter that could carry a payload or tool output", () => {
    // If someone adds one, this test and the ones above have to change with it.
    expect(toolCallRow.length).toBe(2);
    expect(draftRow.length).toBe(3);
  });
});
