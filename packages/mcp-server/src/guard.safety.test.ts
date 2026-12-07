import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineDraftTool, defineReadTool, sinceBeforeUntil, takesTimeWindow, TimeWindowShape } from "./contract.js";
import { InMemoryDraftStore } from "./draft-store.js";
import { checkToolDefinition, ToolGateway, type GuardedTool, type TurnGuard } from "./gateway.js";
import { fakeContext } from "./testing.js";

function world() {
  const seen: Array<Record<string, unknown>> = [];
  const executed: string[] = [];
  const list = defineReadTool({
    name: "cal_list",
    description: "Lists fixture events in a window, for tests.",
    audience: "owner",
    privacy: "standard",
    untrusted: false,
    egress: false,
    input: z.object({ ...TimeWindowShape }),
    output: z.object({ events: z.array(z.string()) }),
    run: async (input) => {
      seen.push(input);
      return { events: [] };
    },
  });
  const remove = defineDraftTool({
    name: "cal_delete",
    description: "Deletes a fixture event, for tests.",
    audience: "owner",
    privacy: "standard",
    changesExisting: true,
    input: z.object({ ref: z.string() }),
    payload: z.object({ ref: z.string() }),
    result: z.object({ ok: z.literal(true) }),
    prepare: async (input) => input,
    preview: (p) => ({ title: `Delete ${p.ref}`, body: p.ref }),
    execute: async (p) => {
      executed.push(p.ref);
      return { ok: true as const };
    },
  });
  const store = new InMemoryDraftStore();
  const gateway = new ToolGateway({ packages: [{ name: "cal", tools: [list, remove] }], store });
  return { gateway, store, seen, executed, list, remove };
}

describe("turn guard: time window", () => {
  it("contract: sinceBeforeUntil refuses a reversed window and accepts an open or ordered one", () => {
    expect(sinceBeforeUntil({ since: "2026-12-08T00:00:00Z", until: "2026-12-07T00:00:00Z" })).toBe(false);
    expect(sinceBeforeUntil({ since: "2026-12-07T00:00:00Z", until: "2026-12-07T00:00:00Z" })).toBe(false);
    expect(sinceBeforeUntil({ since: "2026-12-07T00:00:00Z" })).toBe(true);
    expect(sinceBeforeUntil({ since: "2026-12-07T00:00:00Z", until: "2026-12-08T00:00:00Z" })).toBe(true);
  });

  it("contract: a tool with since and until takes the time window, one without does not", () => {
    const { list, remove } = world();
    expect(takesTimeWindow(list)).toBe(true);
    expect(takesTimeWindow(remove)).toBe(false);
  });

  it("turn guard: the brain's since and until reach the read tool instead of the model's", async () => {
    const { gateway, seen } = world();
    const ctx = fakeContext();
    const guard: TurnGuard = {
      input: (tool, input) => (tool.timeWindow ? { ...(input as object), since: "2026-12-06T21:00:00.000Z", until: "2026-12-07T21:00:00.000Z" } : input),
    };
    gateway.turnState(ctx.turnId).guard = guard;
    await gateway.call("cal_list", { since: "2024-01-01T00:00:00Z" }, ctx);
    expect(seen).toEqual([{ since: "2026-12-06T21:00:00.000Z", until: "2026-12-07T21:00:00.000Z" }]);
  });

  it("turn guard: the guard is told which tools take a window and which drafts change existing things", async () => {
    const { gateway } = world();
    const ctx = fakeContext();
    const told: GuardedTool[] = [];
    gateway.turnState(ctx.turnId).guard = { observe: (tool) => void told.push(tool) };
    await gateway.call("cal_list", {}, ctx);
    await gateway.call("cal_delete", { ref: "a" }, ctx);
    expect(told).toEqual([
      { name: "cal_list", kind: "read", source: "cal", privacy: "standard", timeWindow: true, changesExisting: false },
      { name: "cal_delete", kind: "draft", source: "cal", privacy: "standard", timeWindow: false, changesExisting: true },
    ]);
  });
});

describe("turn guard: unclear requests never become drafts", () => {
  it("turn guard: a refused draft returns needs_clarification and nothing reaches the draft store", async () => {
    const { gateway, store, executed } = world();
    const ctx = fakeContext();
    gateway.turnState(ctx.turnId).guard = { refuseDraft: () => "Two events match. Ask which one." };
    const result = await gateway.call("cal_delete", { ref: "a" }, ctx);
    expect(result).toMatchObject({ ok: false, error: { code: "needs_clarification", message: "Two events match. Ask which one." } });
    expect(await store.list()).toEqual([]);
    expect(executed).toEqual([]);
  });

  it("turn guard: a guard that throws refuses the call instead of letting it through", async () => {
    const { gateway, store } = world();
    const ctx = fakeContext();
    gateway.turnState(ctx.turnId).guard = {
      input: () => {
        throw new Error("boom");
      },
    };
    expect(await gateway.call("cal_delete", { ref: "a" }, ctx)).toMatchObject({ ok: false, error: { code: "needs_clarification" } });
    expect(await store.list()).toEqual([]);
  });

  it("turn guard: refuseDraft sees the checked draft input, so a refusal can be about one target only", async () => {
    const { gateway } = world();
    const ctx = fakeContext();
    const asked: unknown[] = [];
    gateway.turnState(ctx.turnId).guard = { refuseDraft: (_tool, input) => void asked.push(input) };
    await gateway.call("cal_delete", { ref: "a" }, ctx);
    expect(asked).toEqual([{ ref: "a" }]);
  });

  it("turn guard: a refusal decided after waiting (async) still stops the draft, and a guard that rejects refuses", async () => {
    const { gateway, store } = world();
    const ctx = fakeContext();
    gateway.turnState(ctx.turnId).guard = { refuseDraft: async () => "Two people match." };
    expect(await gateway.call("cal_delete", { ref: "a" }, ctx)).toMatchObject({ ok: false, error: { code: "needs_clarification" } });
    gateway.turnState(ctx.turnId).guard = { refuseDraft: () => Promise.reject(new Error("directory down")) };
    expect(await gateway.call("cal_delete", { ref: "a" }, ctx)).toMatchObject({ ok: false, error: { code: "needs_clarification" } });
    expect(await store.list()).toEqual([]);
  });

  it("turn guard: refuseDraft is never asked about read tools", async () => {
    const { gateway } = world();
    const ctx = fakeContext();
    gateway.turnState(ctx.turnId).guard = { refuseDraft: () => "no" };
    expect(await gateway.call("cal_list", {}, ctx)).toMatchObject({ ok: true });
  });

  it("turn guard: the guard ends with the turn", async () => {
    const { gateway } = world();
    const ctx = fakeContext();
    gateway.turnState(ctx.turnId).guard = { refuseDraft: () => "no" };
    gateway.endTurn(ctx.turnId);
    expect(await gateway.call("cal_delete", { ref: "a" }, ctx)).toMatchObject({ ok: true, kind: "draft" });
  });

  it("contract: changesExisting must be a boolean when set", () => {
    const { remove } = world();
    expect(checkToolDefinition({ ...remove, changesExisting: "yes" } as never)).toContain("changesExisting must be true or false when set");
  });
});
