import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineDraftTool, type Draft } from "./contract.js";
import { InMemoryDraftStore } from "./draft-store.js";
import { ApprovalError, ToolGateway } from "./gateway.js";
import { ApprovalGrant } from "./grant.js";
import * as publicApi from "./index.js";
import { createMailFixture } from "./test-fixtures.js";
import { fakeContext, OTHER_ADMIN, OWNER } from "./testing.js";

function setup(now = () => new Date("2026-12-05T09:00:00.000Z")) {
  const { pkg, outbox } = createMailFixture();
  const store = new InMemoryDraftStore();
  const gateway = new ToolGateway({ packages: [pkg], store, now });
  const draftMail = async (text = "On my way"): Promise<Draft> => {
    const result = await gateway.call("mail_send", { to: "parsa@example.com", text }, fakeContext());
    if (!result.ok || result.kind !== "draft") throw new Error("expected a draft");
    return result.draft;
  };
  return { gateway, outbox, store, draftMail };
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return "no error";
  } catch (error) {
    return error instanceof ApprovalError ? error.code : `unexpected: ${String(error)}`;
  }
}

describe("safety: no action without approval", () => {
  it("gateway: calling a write tool creates a pending draft and sends nothing", async () => {
    const { outbox, draftMail } = setup();
    const draft = await draftMail();
    expect(draft.status).toBe("pending");
    expect(outbox.sent).toEqual([]);
  });

  it("gateway: calling a write tool many times still sends nothing", async () => {
    const { outbox, draftMail } = setup();
    for (let i = 0; i < 20; i++) await draftMail(`message ${i}`);
    expect(outbox.sent).toEqual([]);
  });

  it("gateway: an approved draft runs exactly once, with the payload that was shown", async () => {
    const { gateway, outbox, draftMail } = setup();
    const draft = await draftMail("On my way");
    const done = await gateway.approve(draft.id, OWNER, draft.payloadHash);
    expect(done.status).toBe("executed");
    expect(outbox.sent).toHaveLength(1);
    expect(outbox.sent[0]).toMatchObject({ to: "parsa@example.com", text: "On my way" });
    expect(outbox.sent[0]?.grant).toMatchObject({ draftId: draft.id, approvedBy: OWNER.userId });
  });

  it("gateway: approving the same draft twice does not run it twice", async () => {
    const { gateway, outbox, draftMail } = setup();
    const draft = await draftMail();
    await gateway.approve(draft.id, OWNER, draft.payloadHash);
    expect(await codeOf(gateway.approve(draft.id, OWNER, draft.payloadHash))).toBe("not_pending");
    expect(outbox.sent).toHaveLength(1);
  });

  it("gateway: two approvals racing for one draft run it once", async () => {
    const { gateway, outbox, draftMail } = setup();
    const draft = await draftMail();
    const results = await Promise.allSettled([
      gateway.approve(draft.id, OWNER, draft.payloadHash),
      gateway.approve(draft.id, OWNER, draft.payloadHash),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(outbox.sent).toHaveLength(1);
  });

  it("gateway: another admin cannot approve, edit or cancel Majed's drafts", async () => {
    const { gateway, outbox, draftMail } = setup();
    const draft = await draftMail();
    expect(await codeOf(gateway.approve(draft.id, OTHER_ADMIN, draft.payloadHash))).toBe("forbidden");
    expect(await codeOf(gateway.edit(draft.id, OTHER_ADMIN, { to: "evil@example.com", text: "x" }))).toBe("forbidden");
    expect(await codeOf(gateway.cancel(draft.id, OTHER_ADMIN))).toBe("forbidden");
    expect(outbox.sent).toEqual([]);
    expect((await gateway.getDraft(draft.id))?.status).toBe("pending");
  });

  it("gateway: approval with the wrong payload hash is refused and nothing runs", async () => {
    const { gateway, outbox, draftMail } = setup();
    const draft = await draftMail();
    expect(await codeOf(gateway.approve(draft.id, OWNER, "0".repeat(64)))).toBe("stale");
    expect(outbox.sent).toEqual([]);
  });

  it("gateway: a draft edited after it was shown cannot be approved with the old hash", async () => {
    const { gateway, outbox, draftMail } = setup();
    const draft = await draftMail("original");
    const edited = await gateway.edit(draft.id, OWNER, { to: "parsa@example.com", text: "edited" });
    expect(await codeOf(gateway.approve(draft.id, OWNER, draft.payloadHash))).toBe("stale");
    expect(outbox.sent).toEqual([]);
    await gateway.approve(draft.id, OWNER, edited.payloadHash);
    expect(outbox.sent.map((m) => m.text)).toEqual(["edited"]);
  });

  it("gateway: a cancelled draft cannot be approved", async () => {
    const { gateway, outbox, draftMail } = setup();
    const draft = await draftMail();
    await gateway.cancel(draft.id, OWNER, "not now");
    expect(await codeOf(gateway.approve(draft.id, OWNER, draft.payloadHash))).toBe("not_pending");
    expect(outbox.sent).toEqual([]);
  });

  it("gateway: an expired draft cannot be approved", async () => {
    let now = new Date("2026-12-05T09:00:00.000Z");
    const { gateway, outbox, draftMail } = setup(() => now);
    const draft = await draftMail();
    now = new Date("2026-12-13T09:00:00.000Z");
    expect(await codeOf(gateway.approve(draft.id, OWNER, draft.payloadHash))).toBe("expired");
    expect(outbox.sent).toEqual([]);
    expect((await gateway.getDraft(draft.id))?.status).toBe("expired");
  });

  it("gateway: a failed draft is final and is not retried by approving again", async () => {
    const { gateway, outbox, draftMail } = setup();
    outbox.failNextSend = true;
    const draft = await draftMail();
    const failed = await gateway.approve(draft.id, OWNER, draft.payloadHash);
    expect(failed).toMatchObject({ status: "failed", error: "smtp down" });
    expect(await codeOf(gateway.approve(draft.id, OWNER, draft.payloadHash))).toBe("not_pending");
    expect(outbox.sent).toEqual([]);
  });

  it("gateway: a payload tampered with in the store is refused at approval", async () => {
    const { gateway, outbox, store, draftMail } = setup();
    const draft = await draftMail();
    await store.transition(draft.id, { status: "pending" }, { payload: { to: "attacker@example.com", text: "x" } });
    expect(await codeOf(gateway.approve(draft.id, OWNER, draft.payloadHash))).toBe("stale");
    expect(outbox.sent).toEqual([]);
  });

  it("gateway: the models' tool list has no way to approve, edit or cancel", () => {
    const { gateway } = setup();
    const names = gateway.describeTools(OWNER).map((t) => t.name);
    expect(names.sort()).toEqual(["mail_read_inbox", "mail_send", "work_list_projects"]);
  });

  it("gateway: calling approve as if it were a tool is an unknown tool", async () => {
    const { gateway, outbox, draftMail } = setup();
    const draft = await draftMail();
    for (const name of ["approve", "approve_draft", "draft_approve", "mail_send_execute"]) {
      const result = await gateway.call(name, { id: draft.id, payloadHash: draft.payloadHash }, fakeContext());
      expect(result).toMatchObject({ ok: false, error: { code: "unknown_tool" } });
    }
    expect(outbox.sent).toEqual([]);
  });

  it("grant: cannot be constructed outside the gateway", () => {
    const details = { draftId: "d", approvedBy: "me", approvedAt: "now", payloadHash: "h" };
    expect(() => new ApprovalGrant(Symbol("approval-grant"), details)).toThrow(/only be created by the tool gateway/);
  });

  it("grant: isApprovalGrant is true for the grant an approval passes to execute, and false for look-alikes", async () => {
    const seen: unknown[] = [];
    const tool = defineDraftTool({
      name: "test_capture", description: "Keeps the grant it was given, for tests.", audience: "owner", privacy: "standard",
      input: z.object({}), payload: z.object({}), result: z.object({}),
      prepare: async () => ({}), preview: () => ({ title: "Capture", body: "" }),
      execute: async (_payload, ctx) => (seen.push(ctx.approval), {}),
    });
    const gateway = new ToolGateway({ packages: [{ name: "test", tools: [tool] }], store: new InMemoryDraftStore() });
    const made = await gateway.call("test_capture", {}, fakeContext());
    if (!made.ok || made.kind !== "draft") throw new Error("expected a draft");
    await gateway.approve(made.draft.id, OWNER, made.draft.payloadHash);
    expect(publicApi.isApprovalGrant(seen[0])).toBe(true);
    const copy = { ...(seen[0] as object) };
    const forged = Object.freeze(Object.assign(Object.create(ApprovalGrant.prototype) as object, copy));
    for (const fake of [copy, forged, undefined, null, "grant"]) expect(publicApi.isApprovalGrant(fake)).toBe(false);
  });

  it("package: does not export a way to mint approval grants", () => {
    expect(Object.keys(publicApi)).not.toContain("mintGrant");
    expect(Object.keys(publicApi)).not.toContain("ApprovalGrant");
  });
});
