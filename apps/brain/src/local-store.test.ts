import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Draft } from "@assistant/mcp-server";
import { describe, expect, it } from "vitest";
import { CloudLog, type CloudLogRow } from "./cloud-log.js";
import { ConversationOwnerError, LocalStore } from "./local-store.js";
import { localDay } from "./usage.js";

const NOW = "2026-12-05T09:00:00.000Z";

function draft(overrides: Partial<Draft> = {}): Draft {
  return {
    id: "00000000-0000-4000-8000-000000000001",
    tool: "dummy_add_note",
    status: "pending",
    preview: { title: "Add a note", body: "buy milk" },
    payload: { text: "buy milk" },
    payloadHash: "a".repeat(64),
    privacy: "standard",
    taintedBy: [],
    createdBy: { userId: "u1", model: "qwen", conversationId: "c1", turnId: "t1" },
    createdAt: NOW,
    expiresAt: "2026-12-12T09:00:00.000Z",
    ...overrides,
  };
}

describe("local store", () => {
  it("drafts: a stored draft reads back the same", async () => {
    const store = new LocalStore(":memory:");
    await store.drafts.insert(draft());
    expect(await store.drafts.get(draft().id)).toEqual(draft());
    expect(await store.drafts.get("missing")).toBeUndefined();
  });

  it("drafts: a transition applies only from the expected status", async () => {
    const store = new LocalStore(":memory:");
    await store.drafts.insert(draft());
    const approved = await store.drafts.transition(draft().id, { status: "pending" }, { status: "approved", decidedBy: "u1" });
    expect(approved).toMatchObject({ status: "approved", decidedBy: "u1" });
    expect(await store.drafts.transition(draft().id, { status: "pending" }, { status: "cancelled" })).toBeUndefined();
    expect((await store.drafts.get(draft().id))?.status).toBe("approved");
  });

  it("drafts: a transition applies only if the payload hash still matches", async () => {
    const store = new LocalStore(":memory:");
    await store.drafts.insert(draft());
    const stale = await store.drafts.transition(draft().id, { status: "pending", payloadHash: "b".repeat(64) }, { status: "approved" });
    expect(stale).toBeUndefined();
    expect((await store.drafts.get(draft().id))?.status).toBe("pending");
  });

  it("drafts: a transition cannot change the draft's id or write an invalid draft", async () => {
    const store = new LocalStore(":memory:");
    await store.drafts.insert(draft());
    const moved = await store.drafts.transition(draft().id, { status: "pending" }, { id: "00000000-0000-4000-8000-000000000009" });
    expect(moved?.id).toBe(draft().id);
    await expect(store.drafts.transition(draft().id, { status: "pending" }, { status: "sent" as never })).rejects.toThrow();
  });

  it("drafts: lists by status, oldest first", async () => {
    const store = new LocalStore(":memory:");
    await store.drafts.insert(draft({ id: "00000000-0000-4000-8000-000000000002", createdAt: "2026-12-05T10:00:00.000Z" }));
    await store.drafts.insert(draft());
    await store.drafts.insert(draft({ id: "00000000-0000-4000-8000-000000000003", status: "cancelled" }));
    expect((await store.drafts.list({ status: "pending" })).map((d) => d.id.slice(-1))).toEqual(["1", "2"]);
    expect(await store.drafts.list()).toHaveLength(3);
  });

  it("drafts: survive a restart of the brain", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "local-store-test-"));
    try {
      const file = path.join(dir, "nested", "assistant.sqlite");
      const first = new LocalStore(file);
      await first.drafts.insert(draft());
      first.close();
      const second = new LocalStore(file);
      expect((await second.drafts.get(draft().id))?.preview.body).toBe("buy milk");
      second.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("conversations: belong to the user who started them", () => {
    const store = new LocalStore(":memory:");
    expect(store.openConversation("c1", "u1", NOW)).toEqual({ private: false, taintedBy: [] });
    expect(store.openConversation("c1", "u1", NOW)).toEqual({ private: false, taintedBy: [] });
    expect(() => store.openConversation("c1", "u2", NOW)).toThrow(ConversationOwnerError);
    expect(store.conversationOwner("c1")).toBe("u1");
    expect(store.conversationOwner("nope")).toBeUndefined();
  });

  it("conversations: once marked private they stay private, and outside sources accumulate", () => {
    const store = new LocalStore(":memory:");
    store.openConversation("c1", "u1", NOW);
    store.updateConversation("c1", { private: true, taintedBy: ["gmail"] });
    store.updateConversation("c1", { private: false, taintedBy: ["web", "gmail"] });
    expect(store.openConversation("c1", "u1", NOW)).toEqual({ private: true, taintedBy: ["gmail", "web"] });
  });

  it("turns: only finished turns come back, oldest first, newest kept when limited", () => {
    const store = new LocalStore(":memory:");
    store.openConversation("c1", "u1", NOW);
    for (const n of [1, 2, 3]) {
      store.startTurn({
        id: `t${n}`,
        conversationId: "c1",
        userId: "u1",
        createdAt: `2026-12-05T09:0${n}:00.000Z`,
        model: "qwen",
        routeReason: "default",
        request: `q${n}`,
      });
    }
    for (const n of [1, 2]) {
      store.finishTurn({
        id: `t${n}`,
        finishedAt: NOW,
        answer: `a${n}`,
        stopReason: "answered",
        private: false,
        toolCalls: 0,
        durationMs: 5,
        costUsd: undefined,
      });
    }
    expect(store.turns("c1").map((t) => [t.request, t.answer])).toEqual([
      ["q1", "a1"],
      ["q2", "a2"],
    ]);
    expect(store.turns("c1", 1).map((t) => t.request)).toEqual(["q2"]);
    expect(store.getTurn("t3")).toMatchObject({ request: "q3", answer: null });
  });

  it("claude usage: adds up runs and cost per local day", () => {
    const store = new LocalStore(":memory:");
    store.recordClaudeRun({ day: "2026-12-05", at: NOW, turnId: "t1", costUsd: 0.5 });
    store.recordClaudeRun({ day: "2026-12-05", at: NOW, turnId: "t2", costUsd: 0.25 });
    store.recordClaudeRun({ day: "2026-12-06", at: NOW, turnId: "t3", costUsd: 1 });
    expect(store.claudeUsage("2026-12-05")).toEqual({ runs: 2, costUsd: 0.75 });
    expect(store.claudeUsage("2026-12-07")).toEqual({ runs: 0, costUsd: 0 });
  });

  it("claude usage: the day is the Istanbul calendar day, whatever the machine's zone", () => {
    expect(localDay(new Date("2026-12-05T23:59:00+03:00"))).toBe("2026-12-05");
    expect(localDay(new Date("2026-01-06T00:01:00+03:00"))).toBe("2026-01-06");
    // 22:30 UTC on the 5th is already 01:30 on the 6th in Istanbul.
    expect(localDay(new Date("2026-12-05T22:30:00Z"))).toBe("2026-12-06");
  });
});

describe("cloud log outbox", () => {
  const row = (n: number): CloudLogRow => ({
    id: `00000000-0000-4000-8000-00000000000${n}`,
    created_at: NOW,
    actor_id: "u1",
    conversation_id: "c1",
    turn_id: "t1",
    kind: "request",
    model: "qwen",
    tool: null,
    private: false,
    text: `q${n}`,
    meta: {},
    local_ref: "turns/t1",
  });

  it("outbox: rows wait while Supabase is down and go out, once, when it is back", async () => {
    const store = new LocalStore(":memory:");
    const sent: CloudLogRow[] = [];
    let down = true;
    const cloud = new CloudLog(store, {
      async send(rows) {
        if (down) throw new Error("supabase down");
        sent.push(...rows);
      },
    });
    cloud.write(row(1), row(2));
    await cloud.flush().catch(() => {});
    expect(sent).toEqual([]);
    expect(store.pendingCloud()).toHaveLength(2);

    down = false;
    cloud.write(row(3));
    await cloud.flush();
    await cloud.flush();
    expect(sent.map((r) => r.text)).toEqual(["q1", "q2", "q3"]);
    expect(store.pendingCloud()).toEqual([]);
  });

  it("outbox: with no Supabase configured, rows are kept for later", async () => {
    const store = new LocalStore(":memory:");
    const cloud = new CloudLog(store, undefined);
    cloud.write(row(1));
    await cloud.flush();
    expect(store.pendingCloud()).toHaveLength(1);
  });

  it("outbox: a row that breaks the privacy rule is refused before it is queued", () => {
    const store = new LocalStore(":memory:");
    const cloud = new CloudLog(store, undefined);
    expect(() => cloud.write({ ...row(1), private: true, text: "secret" })).toThrow();
    expect(store.pendingCloud()).toEqual([]);
  });
});
