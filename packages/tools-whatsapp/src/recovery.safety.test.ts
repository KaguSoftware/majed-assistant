import { InMemoryDraftStore, ToolGateway, type Draft, type GatewayEvent } from "@assistant/mcp-server";
import { OWNER } from "@assistant/mcp-server/testing";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { claimDraft, LEDGER_DIR, readLedger } from "./send.js";
import { sendWorld, START } from "./testing/send-world.js";

let world: ReturnType<typeof sendWorld> | undefined;
afterEach(() => world?.close());

/** A send the brain died in the middle of: the draft approved in the store, its id claimed, no outcome. */
async function crashedSend(outcome?: "sent" | "stopped" | "unconfirmed", claimedAgoMs = 3 * 60_000, pid?: number) {
  const w = (world = sendWorld());
  const events: GatewayEvent[] = [];
  const store = new InMemoryDraftStore();
  const gateway = new ToolGateway({ packages: [w.pkg], store, now: () => w.host.now(), onEvent: (e) => void events.push(e) });
  const made = await gateway.call("whatsapp_draft_send", { chat: "Parsa", text: "On my way" }, { caller: OWNER, conversationId: "c", turnId: "t", model: "qwen", signal: new AbortController().signal });
  if (!made.ok || made.kind !== "draft") throw new Error("expected a draft");
  const approved = (await store.transition(made.draft.id, { status: "pending" }, { status: "approved", decidedAt: START.toISOString(), decidedBy: OWNER.userId })) as Draft;
  claimDraft(w.dataDir, { draftId: approved.id, payloadHash: approved.payloadHash, claimedAt: new Date(START.getTime() - claimedAgoMs).toISOString(), ...(pid === undefined ? {} : { pid }) });
  if (outcome) {
    // An outcome was written before the crash: that record is finished and must stay as it is.
    const file = join(w.dataDir, LEDGER_DIR, `${approved.id}.json`);
    const entry = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    writeFileSync(file, JSON.stringify({ ...entry, outcome, finishedAt: START.toISOString() }));
  }
  return { w, gateway, store, events, draft: approved };
}

const ledgerText = (w: ReturnType<typeof sendWorld>) =>
  readdirSync(join(w.dataDir, LEDGER_DIR))
    .map((f) => readFileSync(join(w.dataDir, LEDGER_DIR, f), "utf8"))
    .join("\n");

describe("safety: a send the brain died in the middle of", () => {
  it("recovery: a claimed send without an outcome is reported once as failed, may or may not have gone out, and is never resent", async () => {
    const { w, gateway, store, events, draft } = await crashedSend();
    const recovered = await gateway.recoverInterrupted();
    expect(recovered.map((d) => d.id)).toEqual([draft.id]);
    const after = await store.get(draft.id);
    expect(after?.status).toBe("failed");
    expect(after?.error).toMatch(/may or may not have gone out.*check (the chat in )?WhatsApp/);
    expect(events.filter((e) => e.type === "draft_failed")).toHaveLength(1);
    expect(readLedger(w.dataDir, draft.id)?.outcome).toBe("interrupted");
    expect(w.ui.calls).toEqual([]);
    expect(w.ui.opened).toEqual([]);
    expect(w.ui.presses).toEqual([]);
  });

  it("recovery: a second start finds nothing and changes nothing", async () => {
    const { w, gateway, events } = await crashedSend();
    await gateway.recoverInterrupted();
    const before = ledgerText(w);
    expect(await gateway.recoverInterrupted()).toEqual([]);
    expect(await w.pkg.interruptedDrafts?.()).toEqual([]);
    expect(events.filter((e) => e.type === "draft_failed")).toHaveLength(1);
    expect(ledgerText(w)).toBe(before);
    expect(w.ui.calls).toEqual([]);
  });

  it("recovery: records that already have an outcome are left exactly as they are", async () => {
    for (const outcome of ["sent", "stopped", "unconfirmed"] as const) {
      const { w, gateway, store, draft } = await crashedSend(outcome);
      const before = ledgerText(w);
      expect(await gateway.recoverInterrupted(), outcome).toEqual([]);
      expect(ledgerText(w), outcome).toBe(before);
      expect((await store.get(draft.id))?.status, outcome).toBe("approved");
      w.close();
    }
  });

  it("recovery: a send claimed in the last 2 minutes is left alone (another brain may be sending it now) and picked up at a later start", async () => {
    const { w, gateway, store, draft } = await crashedSend(undefined, 30_000);
    expect(await gateway.recoverInterrupted()).toEqual([]);
    expect(readLedger(w.dataDir, draft.id)?.outcome).toBe("claimed");
    expect((await store.get(draft.id))?.status).toBe("approved");
    w.setClock(new Date(START.getTime() + 3 * 60_000));
    expect((await gateway.recoverInterrupted()).map((d) => d.id)).toEqual([draft.id]);
  });

  it("recovery: a send claimed seconds ago by a brain process that has since died is reported at once, not left for a later start", async () => {
    const deadPid = spawnSync("true").pid;
    const { w, gateway, store, draft } = await crashedSend(undefined, 10_000, deadPid);
    expect((await gateway.recoverInterrupted()).map((d) => d.id)).toEqual([draft.id]);
    expect(readLedger(w.dataDir, draft.id)?.outcome).toBe("interrupted");
    expect((await store.get(draft.id))?.status).toBe("failed");
  });

  it("recovery: a send claimed seconds ago by a brain process that is still running is left alone", async () => {
    const { w, gateway, draft } = await crashedSend(undefined, 10_000, process.ppid);
    expect(await gateway.recoverInterrupted()).toEqual([]);
    expect(readLedger(w.dataDir, draft.id)?.outcome).toBe("claimed");
  });

  it("recovery: the hook never reads the message text or the chat into its report", async () => {
    const { w } = await crashedSend();
    const report = await w.pkg.interruptedDrafts?.();
    expect(JSON.stringify(report)).not.toMatch(/On my way|Parsa|905551110001/);
  });
});
