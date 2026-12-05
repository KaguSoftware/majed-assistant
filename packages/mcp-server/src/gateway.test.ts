import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineDraftTool, defineReadTool, DraftSchema, type ToolDefinition } from "./contract.js";
import { InMemoryDraftStore } from "./draft-store.js";
import { checkToolDefinition, hashPayload, ToolGateway, type GatewayEvent } from "./gateway.js";
import { createMailFixture } from "./test-fixtures.js";
import { fakeContext, OTHER_ADMIN, OWNER } from "./testing.js";

function setup() {
  const { pkg, outbox } = createMailFixture([{ from: "parsa@example.com", text: "see you at 5" }]);
  const events: GatewayEvent[] = [];
  const gateway = new ToolGateway({
    packages: [pkg],
    store: new InMemoryDraftStore(),
    onEvent: (e) => events.push(e),
  });
  return { gateway, outbox, events };
}

const goodRead = {
  name: "notes_search",
  description: "Searches the notes and returns matches.",
  audience: "owner" as const,
  privacy: "standard" as const,
  untrusted: false,
  egress: false,
  input: z.object({ query: z.string() }),
  output: z.object({ hits: z.array(z.string()) }),
  run: async () => ({ hits: [] }),
};

describe("gateway: calling tools", () => {
  it("read tool: returns schema-valid output", async () => {
    const { gateway } = setup();
    const result = await gateway.call("mail_read_inbox", {}, fakeContext());
    expect(result).toEqual({
      ok: true,
      kind: "read",
      tool: "mail_read_inbox",
      output: { messages: [{ from: "parsa@example.com", text: "see you at 5" }] },
      privacy: "private",
      untrusted: true,
    });
  });

  it("read tool: applies input defaults from the schema", async () => {
    const { gateway } = setup();
    expect(await gateway.call("work_list_projects", undefined, fakeContext())).toMatchObject({ ok: true });
  });

  it("any tool: input that fails its schema is refused with invalid_input", async () => {
    const { gateway } = setup();
    const result = await gateway.call("work_list_projects", { limit: 999 }, fakeContext());
    expect(result).toMatchObject({ ok: false, error: { code: "invalid_input" } });
  });

  it("any tool: an unknown name is refused with unknown_tool", async () => {
    const { gateway } = setup();
    expect(await gateway.call("nope_tool", {}, fakeContext())).toMatchObject({
      ok: false,
      error: { code: "unknown_tool" },
    });
  });

  it("read tool: output that fails its schema is refused with invalid_output", async () => {
    const broken = defineReadTool({ ...goodRead, run: async () => ({ hits: [1, 2] }) as never });
    const gateway = new ToolGateway({ packages: [{ name: "notes", tools: [broken] }], store: new InMemoryDraftStore() });
    expect(await gateway.call("notes_search", { query: "x" }, fakeContext())).toMatchObject({
      ok: false,
      error: { code: "invalid_output" },
    });
  });

  it("read tool: a thrown error becomes tool_failed, not a crash", async () => {
    const broken = defineReadTool({
      ...goodRead,
      run: async () => {
        throw new Error("database is locked");
      },
    });
    const gateway = new ToolGateway({ packages: [{ name: "notes", tools: [broken] }], store: new InMemoryDraftStore() });
    expect(await gateway.call("notes_search", { query: "x" }, fakeContext())).toEqual({
      ok: false,
      tool: "notes_search",
      error: { code: "tool_failed", message: "database is locked" },
    });
  });

  it("audience: another admin cannot call an owner-only tool", async () => {
    const { gateway } = setup();
    const result = await gateway.call("mail_read_inbox", {}, fakeContext({ caller: OTHER_ADMIN }));
    expect(result).toMatchObject({ ok: false, error: { code: "forbidden" } });
  });

  it("audience: another admin is only shown admin tools", () => {
    const { gateway } = setup();
    expect(gateway.describeTools(OTHER_ADMIN).map((t) => t.name)).toEqual(["work_list_projects"]);
  });

  it("describeTools: gives each tool a JSON Schema and marks drafts as needing approval", () => {
    const { gateway } = setup();
    const send = gateway.describeTools(OWNER).find((t) => t.name === "mail_send");
    expect(send?.kind).toBe("draft");
    expect(send?.description).toContain("Nothing happens until Majed approves it.");
    expect(send?.inputSchema).toMatchObject({ type: "object", required: ["to", "text"] });
  });

  it("render: strips secrets from tool output before a model sees it", async () => {
    const leaky = defineReadTool({
      ...goodRead,
      run: async () => ({ hits: ["token ghp_abcdefghijklmnopqrstuvwxyz0123456789 is in the readme"] }),
    });
    const gateway = new ToolGateway({ packages: [{ name: "notes", tools: [leaky] }], store: new InMemoryDraftStore() });
    const text = gateway.render(await gateway.call("notes_search", { query: "x" }, fakeContext()));
    expect(text).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123456789");
    expect(text).toContain("[REDACTED github-token]");
  });

  it("render: a draft result tells the model nothing has been sent", async () => {
    const { gateway } = setup();
    const text = gateway.render(await gateway.call("mail_send", { to: "p@example.com", text: "hi" }, fakeContext()));
    expect(text).toMatch(/^Draft [0-9a-f-]{36} is waiting for Majed's approval: "Mail to p@example.com"/);
    expect(text).toContain("Nothing has been sent or changed.");
  });

  it("turn state: counts calls and remembers a private read", async () => {
    const { gateway } = setup();
    await gateway.call("work_list_projects", {}, fakeContext());
    expect(gateway.turnState("turn-1")).toMatchObject({ calls: 1, privateRead: false });
    await gateway.call("mail_read_inbox", {}, fakeContext());
    expect(gateway.turnState("turn-1")).toMatchObject({ calls: 2, privateRead: true });
  });

  it("events: reports each tool call with its privacy", async () => {
    const { gateway, events } = setup();
    await gateway.call("mail_read_inbox", {}, fakeContext());
    await gateway.call("nope_tool", {}, fakeContext());
    expect(events.map((e) => (e.type === "tool_call" ? [e.tool, e.privacy, e.result.ok] : e.type))).toEqual([
      ["mail_read_inbox", "private", true],
      ["nope_tool", "private", false],
    ]);
  });

  it("events: a listener that throws does not break the call", async () => {
    const { pkg } = createMailFixture();
    const gateway = new ToolGateway({
      packages: [pkg],
      store: new InMemoryDraftStore(),
      onEvent: () => {
        throw new Error("logger down");
      },
    });
    expect(await gateway.call("work_list_projects", {}, fakeContext())).toMatchObject({ ok: true });
  });
});

describe("gateway: drafts", () => {
  it("draft: is a schema-valid Draft with a hash of its payload", async () => {
    const { gateway } = setup();
    const result = await gateway.call("mail_send", { to: "p@example.com", text: "hi" }, fakeContext());
    if (!result.ok || result.kind !== "draft") throw new Error("expected a draft");
    expect(DraftSchema.safeParse(result.draft).success).toBe(true);
    expect(result.draft.payloadHash).toBe(hashPayload({ text: "hi", to: "p@example.com" }));
    expect(result.draft.createdBy).toEqual({
      userId: OWNER.userId,
      model: "qwen",
      conversationId: "conversation-1",
      turnId: "turn-1",
    });
  });

  it("draft: a standard draft written after a private read is private", async () => {
    const note = defineDraftTool({
      name: "notes_add",
      description: "Adds a note, for tests.",
      audience: "owner",
      privacy: "standard",
      input: z.object({ text: z.string() }),
      payload: z.object({ text: z.string() }),
      result: z.object({ ok: z.literal(true) }),
      prepare: async (i) => i,
      preview: (p) => ({ title: "Add note", body: p.text }),
      execute: async () => ({ ok: true as const }),
    });
    const { pkg } = createMailFixture();
    const gateway = new ToolGateway({
      packages: [pkg, { name: "notes", tools: [note] }],
      store: new InMemoryDraftStore(),
    });
    const before = await gateway.call("notes_add", { text: "a" }, fakeContext({ turnId: "t1" }));
    expect(before.ok && before.kind === "draft" && before.draft.privacy).toBe("standard");
    await gateway.call("mail_read_inbox", {}, fakeContext({ turnId: "t2" }));
    const after = await gateway.call("notes_add", { text: "b" }, fakeContext({ turnId: "t2" }));
    expect(after.ok && after.kind === "draft" && after.draft.privacy).toBe("private");
  });

  it("edit: keeps the model's original payload and refreshes preview and hash", async () => {
    const { gateway } = setup();
    const result = await gateway.call("mail_send", { to: "p@example.com", text: "first" }, fakeContext());
    if (!result.ok || result.kind !== "draft") throw new Error("expected a draft");
    const edited = await gateway.edit(result.draft.id, OWNER, { to: "p@example.com", text: "second" });
    const again = await gateway.edit(result.draft.id, OWNER, { to: "p@example.com", text: "third" });
    expect(edited.preview.body).toBe("second");
    expect(edited.payloadHash).not.toBe(result.draft.payloadHash);
    expect(again.originalPayload).toEqual({ to: "p@example.com", text: "first" });
    expect(again.status).toBe("pending");
  });

  it("edit: a payload that fails the tool's schema is refused", async () => {
    const { gateway } = setup();
    const result = await gateway.call("mail_send", { to: "p@example.com", text: "first" }, fakeContext());
    if (!result.ok || result.kind !== "draft") throw new Error("expected a draft");
    await expect(gateway.edit(result.draft.id, OWNER, { to: "" })).rejects.toMatchObject({ code: "invalid_payload" });
  });

  it("edit: a payload whose preview is too long is refused as invalid_payload, not a crash", async () => {
    const { gateway } = setup();
    const result = await gateway.call("mail_send", { to: "p@example.com", text: "first" }, fakeContext());
    if (!result.ok || result.kind !== "draft") throw new Error("expected a draft");
    await expect(gateway.edit(result.draft.id, OWNER, { to: "p@example.com", text: "x".repeat(20_001) })).rejects.toMatchObject({
      code: "invalid_payload",
    });
    expect((await gateway.getDraft(result.draft.id))?.preview.body).toBe("first");
  });

  it("listDrafts: asks the store for only the status it needs", async () => {
    const store = new InMemoryDraftStore();
    const asked: unknown[] = [];
    const list = store.list.bind(store);
    store.list = async (filter) => {
      asked.push(filter);
      return list(filter);
    };
    const { pkg } = createMailFixture();
    const gateway = new ToolGateway({ packages: [pkg], store });
    await gateway.listDrafts({ status: "pending" });
    expect(asked).toEqual([{ status: "pending" }]);
  });

  it("render: a draft title has secrets stripped", async () => {
    const { gateway } = setup();
    const text = gateway.render(
      await gateway.call("mail_send", { to: "ghp_abcdefghijklmnopqrstuvwxyz0123456789", text: "hi" }, fakeContext()),
    );
    expect(text).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123456789");
  });

  it("listDrafts: filters by status", async () => {
    const { gateway } = setup();
    const a = await gateway.call("mail_send", { to: "a@example.com", text: "a" }, fakeContext());
    await gateway.call("mail_send", { to: "b@example.com", text: "b" }, fakeContext());
    if (!a.ok || a.kind !== "draft") throw new Error("expected a draft");
    await gateway.cancel(a.draft.id, OWNER);
    expect((await gateway.listDrafts({ status: "pending" })).map((d) => d.preview.title)).toEqual([
      "Mail to b@example.com",
    ]);
    expect(await gateway.listDrafts()).toHaveLength(2);
  });

  it("events: draft lifecycle is reported in order", async () => {
    const { gateway, events } = setup();
    const result = await gateway.call("mail_send", { to: "p@example.com", text: "hi" }, fakeContext());
    if (!result.ok || result.kind !== "draft") throw new Error("expected a draft");
    await gateway.approve(result.draft.id, OWNER, result.draft.payloadHash);
    expect(events.map((e) => e.type)).toEqual(["draft_created", "tool_call", "draft_approved", "draft_executed"]);
  });

  it("hashPayload: does not depend on key order", () => {
    expect(hashPayload({ a: 1, b: { c: [1, 2], d: "x" } })).toBe(hashPayload({ b: { d: "x", c: [1, 2] }, a: 1 }));
    expect(hashPayload({ a: 1 })).not.toBe(hashPayload({ a: 2 }));
  });
});

describe("gateway: registering tools", () => {
  const problemsOf = (patch: Record<string, unknown>) =>
    checkToolDefinition({ ...goodRead, kind: "read", ...patch } as unknown as ToolDefinition);

  it("registration: a valid tool has no problems", () => {
    expect(problemsOf({})).toEqual([]);
  });

  it("registration: a name without a package prefix is refused", () => {
    expect(problemsOf({ name: "search" })[0]).toMatch(/snake_case with a package prefix/);
    expect(problemsOf({ name: "Notes_Search" })).toHaveLength(1);
  });

  it("registration: a read tool that does not say whether it is untrusted is refused", () => {
    expect(problemsOf({ untrusted: undefined })).toEqual(["read tools must set untrusted to true or false"]);
  });

  it("registration: a read tool with an execute function is refused", () => {
    expect(problemsOf({ execute: async () => {} })).toEqual(["read tools cannot have execute; make it a draft tool"]);
  });

  it("registration: a private tool open to all admins is refused", () => {
    expect(problemsOf({ privacy: "private", audience: "admin" })).toEqual(["private tools must have audience owner"]);
  });

  it("registration: a kind other than read or draft is refused", () => {
    expect(problemsOf({ kind: "write" })).toContain('kind must be "read" or "draft"');
  });

  it("registration: a draft tool missing execute, preview or prepare is refused", () => {
    expect(problemsOf({ kind: "draft", payload: z.object({}), result: z.object({}) })).toEqual([
      "prepare is missing",
      "preview is missing",
      "execute is missing",
    ]);
  });

  it("registration: the gateway refuses to start with a broken tool", () => {
    const bad = { ...goodRead, kind: "read", name: "bad" } as unknown as ToolDefinition;
    expect(() => new ToolGateway({ packages: [{ name: "notes", tools: [bad] }], store: new InMemoryDraftStore() })).toThrow(
      /tool "bad" in package "notes" breaks the contract/,
    );
  });

  it("registration: the gateway refuses two tools with the same name", () => {
    const tool = defineReadTool(goodRead);
    expect(
      () =>
        new ToolGateway({
          packages: [
            { name: "a", tools: [tool] },
            { name: "b", tools: [tool] },
          ],
          store: new InMemoryDraftStore(),
        }),
    ).toThrow(/registered twice/);
  });
});
