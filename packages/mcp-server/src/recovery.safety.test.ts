import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineDraftTool, type Draft, type ToolPackage } from "./contract.js";
import { InMemoryDraftStore } from "./draft-store.js";
import { ToolGateway, type GatewayEvent } from "./gateway.js";
import { fakeContext, OWNER } from "./testing.js";

/** A package with one draft tool that never finishes on its own, and a recovery hook that reports what it is told to. */
function world(report: (ids: { mine: string[]; other: string[] }) => Array<{ draftId: string; error: string }>) {
  const runs: string[] = [];
  const tool = (name: string) =>
    defineDraftTool({
      name,
      description: "A draft tool for recovery tests.",
      audience: "owner",
      privacy: "private",
      input: z.object({}),
      payload: z.object({}),
      result: z.object({}),
      prepare: async () => ({}),
      preview: () => ({ title: name, body: "" }),
      execute: async () => (runs.push(name), {}),
    });
  const ids = { mine: [] as string[], other: [] as string[] };
  let calls = 0;
  const mine: ToolPackage = { name: "mine", tools: [tool("mine_send")], interruptedDrafts: async () => (calls++, report(ids)) };
  const other: ToolPackage = { name: "other", tools: [tool("other_send")] };
  const store = new InMemoryDraftStore();
  const events: GatewayEvent[] = [];
  const gateway = new ToolGateway({ packages: [mine, other], store, onEvent: (e) => void events.push(e) });
  /** A draft that was approved and never finished, as after a crash mid-send. */
  async function stuck(name: string, status: "approved" | "pending" = "approved"): Promise<Draft> {
    const made = await gateway.call(name, {}, fakeContext());
    if (!made.ok || made.kind !== "draft") throw new Error("expected a draft");
    if (status === "pending") return made.draft;
    const approved = await store.transition(made.draft.id, { status: "pending" }, { status: "approved", decidedAt: new Date().toISOString(), decidedBy: OWNER.userId });
    if (!approved) throw new Error("could not approve");
    return approved;
  }
  return { gateway, store, events, runs, ids, stuck, calls: () => calls };
}

const LOST = "The brain stopped in the middle of this send. It may or may not have gone out: check WhatsApp.";

describe("safety: drafts a package left half-run after a crash", () => {
  it("recovery: an approved draft the package reports is marked failed with its message, emitted as draft_failed, and never run", async () => {
    const w = world((ids) => ids.mine.map((draftId) => ({ draftId, error: LOST })));
    const draft = await w.stuck("mine_send");
    w.ids.mine.push(draft.id);
    const recovered = await w.gateway.recoverInterrupted();
    expect(recovered.map((d) => [d.id, d.status, d.error])).toEqual([[draft.id, "failed", LOST]]);
    expect((await w.store.get(draft.id))?.status).toBe("failed");
    expect(w.events.filter((e) => e.type === "draft_failed").map((e) => (e.type === "draft_failed" ? e.draft.id : ""))).toEqual([draft.id]);
    expect(w.runs).toEqual([]);
  });

  it("recovery: a package cannot fail another package's draft, nor a draft that is not approved", async () => {
    const w = world((ids) => [...ids.other, ...ids.mine].map((draftId) => ({ draftId, error: LOST })));
    const others = await w.stuck("other_send");
    const pending = await w.stuck("mine_send", "pending");
    w.ids.other.push(others.id);
    w.ids.mine.push(pending.id);
    expect(await w.gateway.recoverInterrupted()).toEqual([]);
    expect((await w.store.get(others.id))?.status).toBe("approved");
    expect((await w.store.get(pending.id))?.status).toBe("pending");
    expect(w.events.filter((e) => e.type === "draft_failed")).toEqual([]);
  });

  it("recovery: a draft of the package's own tool that is turned off since this start is still recovered", async () => {
    const w = world((ids) => ids.mine.map((draftId) => ({ draftId, error: LOST })));
    const draft = await w.stuck("mine_send");
    // The next start: the same store, the package without its send tool (sending turned off).
    const restarted = new ToolGateway({
      packages: [{ name: "mine", tools: [], interruptedDrafts: async () => [{ draftId: draft.id, error: LOST }] }],
      store: w.store,
    });
    expect((await restarted.recoverInterrupted()).map((d) => d.status)).toEqual(["failed"]);
  });

  it("recovery: a hook that throws is skipped and changes nothing", async () => {
    const w = world(() => {
      throw new Error("ledger unreadable");
    });
    await expect(w.gateway.recoverInterrupted()).resolves.toEqual([]);
  });
});
