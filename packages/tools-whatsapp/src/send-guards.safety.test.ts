import { ApprovalError, InMemoryDraftStore, ToolGateway } from "@assistant/mcp-server";
import { OTHER_ADMIN, OWNER } from "@assistant/mcp-server/testing";
import { afterEach, describe, expect, it } from "vitest";
import { readLedger } from "./send.js";
import { LEYLA } from "./testing/fixture-db.js";
import { sendWorld, START, type SendWorldOptions } from "./testing/send-world.js";

let world: ReturnType<typeof sendWorld> | undefined;
afterEach(() => world?.close());
const make = (options: SendWorldOptions = {}) => (world = sendWorld(options));

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return "no error";
  } catch (error) {
    return error instanceof ApprovalError ? error.code : `unexpected: ${String(error)}`;
  }
}

describe("safety: a press that errors may still have sent", () => {
  it("press error: pressSend throws after WhatsApp sent the message: the row is found and it is reported as sent, never as nothing sent", async () => {
    const w = make({ ui: { throwOn: "pressSend", pressThenThrow: true } });
    const draft = await w.draft();
    const done = await w.approve(draft);
    expect(done).toMatchObject({ status: "executed", result: { sent: true } });
    expect(readLedger(w.dataDir, draft.id)?.outcome).toBe("sent");
  });

  it("press error: pressSend throws and no row appears: reported as may or may not have gone out, never as nothing sent", async () => {
    const w = make({ ui: { throwOn: "pressSend" } });
    const draft = await w.draft();
    const done = await w.approve(draft);
    expect(done.status).toBe("failed");
    expect(done.error).toMatch(/may or may not have gone out/);
    expect(done.error).not.toMatch(/Nothing was sent/);
    expect(readLedger(w.dataDir, draft.id)?.outcome).toBe("unconfirmed");
    expect(await codeOf(w.approve(draft))).toBe("not_pending");
  });
});

describe("safety: send is only pressed in the approved chat", () => {
  it("wrong person: the message field already holds text before opening, so it stops without opening or typing over it", async () => {
    const w = make({ ui: { before: { focusedRole: "AXTextArea", focusedValue: "ok", paneHeadings: ["Leyla"] } } });
    const done = await w.approve(await w.draft({ chat: "Parsa", text: "ok" }));
    expect(done).toMatchObject({ status: "failed", error: expect.stringMatching(/already has text/) });
    expect(w.ui.opened).toEqual([]);
    expect(w.ui.presses).toEqual([]);
  });

  it("wrong person: the send link is ignored and another chat stays open with the same text: it stops and says the text may still be typed", async () => {
    const w = make({ ui: { screen: () => ({ paneHeadings: ["Leyla"], focusedValue: "ok" }) } });
    const done = await w.approve(await w.draft({ chat: "Parsa", text: "ok" }));
    expect(done.status).toBe("failed");
    expect(done.error).toMatch(/open chat is not Parsa/);
    expect(done.error).toMatch(/may still be typed in WhatsApp's message field/);
    expect(w.ui.presses).toEqual([]);
  });

  it("wrong person: two headings in the conversation pane, even both matching, cannot confirm the chat", async () => {
    const w = make({ ui: { screen: () => ({ paneHeadings: ["Parsa", "Parsa"] }) } });
    const done = await w.approve(await w.draft());
    expect(done).toMatchObject({ status: "failed", error: expect.stringMatching(/more than one heading/) });
    expect(w.ui.presses).toEqual([]);
  });

  it("wrong person: the approved name only in another pane (none beside the message field) does not count", async () => {
    const w = make({ ui: { screen: () => ({ paneHeadings: [], windowTitle: "WhatsApp" }) } });
    const done = await w.approve(await w.draft());
    expect(done).toMatchObject({ status: "failed", error: expect.stringMatching(/could not be confirmed as Parsa/) });
    expect(w.ui.presses).toEqual([]);
  });

  it("wrong person: a message field outside WhatsApp's front window is refused", async () => {
    const w = make({ ui: { screen: () => ({ fieldInWindow: false }) } });
    const done = await w.approve(await w.draft());
    expect(done).toMatchObject({ status: "failed", error: expect.stringMatching(/not in WhatsApp's front window/) });
    expect(w.ui.presses).toEqual([]);
  });

  it("wrong person: an edit pairing Parsa's name with Leyla's number is refused before opening anything", async () => {
    const w = make();
    const draft = await w.draft();
    const edited = await w.gateway.edit(draft.id, OWNER, { ...(draft.payload as object), chatJid: LEYLA, chatName: "Parsa" });
    const done = await w.gateway.approve(draft.id, OWNER, edited.payloadHash);
    expect(done).toMatchObject({ status: "failed", error: expect.stringMatching(/does not match WhatsApp's name/) });
    expect(w.ui.opened).toEqual([]);
  });

  it("press: the UI layer is told the exact header it must still see when it presses", async () => {
    const w = make();
    await w.approve(await w.draft());
    expect(w.ui.pressHeaders).toEqual([{ windowTitle: "WhatsApp", paneHeadings: ["Parsa"] }]);
  });
});

describe("safety: sending is off unless Majed turns it on", () => {
  it("off switch: without WHATSAPP_SEND_ENABLED=on the send tool is not offered to the models at all", async () => {
    for (const value of [undefined, "", "true", "1", "ON", "on "]) {
      const w = make({ enabled: false, env: value === undefined ? {} : { WHATSAPP_SEND_ENABLED: value } });
      expect(w.pkg.tools.map((t) => t.name), String(value)).not.toContain("whatsapp_draft_send");
      const gateway = new ToolGateway({ packages: [w.pkg], store: new InMemoryDraftStore() });
      expect(gateway.describeTools(OWNER).map((t) => t.name)).not.toContain("whatsapp_draft_send");
      w.close();
    }
  });

  it("off switch: turned off after a draft was made, the approved send is refused and nothing opens", async () => {
    const w = make();
    const draft = await w.draft();
    delete w.envVars["WHATSAPP_SEND_ENABLED"];
    const done = await w.approve(draft);
    expect(done).toMatchObject({ status: "failed", error: expect.stringMatching(/turned off/) });
    expect(w.ui.calls).toEqual([]);
  });

  it("off switch: doctor says sending is off and how to turn it on", async () => {
    const w = make({ enabled: false });
    const line = await w.pkg.doctor?.find((d) => d.name === "whatsapp send")?.run();
    expect(line).toMatchObject({ status: "skip", detail: expect.stringMatching(/off/), fix: expect.stringMatching(/WHATSAPP_SEND_ENABLED=on/) });
  });

  it("off switch: on, the doctor line says so", async () => {
    const w = make();
    expect(await w.pkg.doctor?.find((d) => d.name === "whatsapp send")?.run()).toMatchObject({ status: "ok" });
  });
});

describe("safety: errors never quote the number or the text", () => {
  it("errors: a UI error whose message carries the number and the text is reported without them", async () => {
    for (const step of ["openChat", "readScreen", "pressSend"] as const) {
      const w = make({
        ui: { throwOn: step, throwMessage: "Command failed: open whatsapp://send?phone=905551110001&text=the%20vault%20code%20is%20quokka the vault code is quokka" },
      });
      const done = await w.approve(await w.draft({ chat: "Parsa", text: "the vault code is quokka" }));
      expect(done.status, step).toBe("failed");
      expect(done.error, step).not.toMatch(/vault|quokka|905551110001/);
      w.close();
    }
  });
});

describe("safety: the press happens soon after approval, or not at all", () => {
  it("deadline: a slow screen read that pushes past the press deadline stops without pressing", async () => {
    const holder: { w?: ReturnType<typeof sendWorld> } = {};
    const w = make({ ui: { onRead: () => holder.w?.setClock(new Date(holder.w.host.now().getTime() + 20_000)) } });
    holder.w = w;
    const done = await w.approve(await w.draft());
    // Past the window the brain's endpoint refuses the helper's next step, before the send's own check does.
    expect(done).toMatchObject({ status: "failed", error: expect.stringMatching(/Stopped before sending: (it took too long|the brain refused the send helper's step)/) });
    expect(w.ui.presses).toEqual([]);
  });

  it("deadline: the screen wait is measured by the clock, not by counting polls", async () => {
    const holder: { w?: ReturnType<typeof sendWorld> } = {};
    const w = make({
      ui: { screen: () => ({ focusedValue: "not yet" }), onRead: () => holder.w?.setClock(new Date(holder.w.host.now().getTime() + 5_000)) },
    });
    holder.w = w;
    await w.approve(await w.draft());
    expect(w.ui.calls.filter((c) => c === "readScreen").length).toBeLessThanOrEqual(2);
    expect(w.ui.presses).toEqual([]);
  });

  it("cancel: an aborted signal stops the send before pressing", async () => {
    const w = make({ holdExecute: true });
    const draft = await w.draft();
    await w.approve(draft);
    const ctx = { ...w.grants[0]!, signal: AbortSignal.abort() };
    await expect(w.sendTool.execute(draft.payload, ctx)).rejects.toThrow(/cancelled/);
    expect(w.ui.presses).toEqual([]);
  });

  it("draft age: a send draft older than 15 minutes at approval is refused, and Majed is told to ask again", async () => {
    const w = make();
    const draft = await w.draft();
    w.setClock(new Date(START.getTime() + 16 * 60_000));
    const done = await w.approve(draft);
    expect(done).toMatchObject({ status: "failed", error: expect.stringMatching(/more than 15 minutes old.*ask again/i) });
    expect(w.ui.calls).toEqual([]);
  });

  it("draft age: WHATSAPP_SEND_MAX_DRAFT_AGE_MIN raises the limit", async () => {
    const w = make({ env: { WHATSAPP_SEND_MAX_DRAFT_AGE_MIN: "30" } });
    const draft = await w.draft();
    w.setClock(new Date(START.getTime() + 16 * 60_000));
    expect((await w.approve(draft)).status).toBe("executed");
  });

  it("draft age: the card says when the draft expires, in Istanbul time", async () => {
    const w = make();
    const draft = await w.draft();
    expect(draft.preview.fields?.find((f) => f.label === "Expires")?.value).toMatch(/12:15/);
  });
});

describe("safety: second review", () => {
  it("chat list: a pane around the field that also holds the chat list or search results is refused, even with one matching heading", async () => {
    const w = make({ ui: { screen: () => ({ paneHasChatList: true }) } });
    const done = await w.approve(await w.draft());
    expect(done).toMatchObject({ status: "failed", error: expect.stringMatching(/chat list or search results/) });
    expect(w.ui.presses).toEqual([]);
  });

  it("press deadline: the press step is given the deadline, and a press that would land after it is not made and reported as not sent", async () => {
    const holder: { w?: ReturnType<typeof sendWorld> } = {};
    const w = make({ ui: { pressTakes: () => holder.w?.setClock(new Date(holder.w.host.now().getTime() + 40_000)) } });
    holder.w = w;
    const done = await w.approve(await w.draft());
    expect(w.ui.pressDeadlines).toEqual([START.getTime() + 30_000]);
    expect(done).toMatchObject({ status: "failed", error: expect.stringMatching(/Stopped before sending: .*deadline.*Nothing was sent/) });
    expect(w.ui.presses).toEqual([]);
  });

  it("doctor: with sending off, the app, permission and window lines skip without touching WhatsApp, and say how to turn it on", async () => {
    const w = make({ enabled: false });
    for (const name of ["whatsapp send app", "whatsapp send permission", "whatsapp send window"]) {
      const line = await w.pkg.doctor?.find((d) => d.name === name)?.run();
      expect(line, name).toMatchObject({ status: "skip", detail: expect.stringMatching(/WHATSAPP_SEND_ENABLED=on/) });
    }
    expect(w.ui.calls).toEqual([]);
  });

  it("draft age: a draftedAt in the future, as an edit could set it, is refused", async () => {
    const w = make();
    const draft = await w.draft();
    const future = new Date(START.getTime() + 60 * 60_000).toISOString();
    const edited = await w.gateway.edit(draft.id, OWNER, { ...(draft.payload as object), draftedAt: future });
    const done = await w.gateway.approve(draft.id, OWNER, edited.payloadHash);
    expect(done).toMatchObject({ status: "failed", error: expect.stringMatching(/later than its approval/) });
    expect(w.ui.calls).toEqual([]);
  });
});

describe("safety: once press-send has begun, only the database decides", () => {
  it("press: a report that send was not pressed, while a confirming row appears, is reported as sent, never as nothing sent", async () => {
    const w = make({ ui: { pressLies: true } });
    const draft = await w.draft();
    const done = await w.approve(draft);
    expect(done).toMatchObject({ status: "executed", result: { sent: true } });
    expect(readLedger(w.dataDir, draft.id)?.outcome).toBe("sent");
  });

  it("press: a keyed report of no press while the database cannot be read is may or may not have gone out, never nothing sent", async () => {
    const holder: { w?: ReturnType<typeof sendWorld> } = {};
    const w = make({ ui: { press: { pressed: false, reason: "x" }, pressTakes: () => holder.w?.breakReader() } });
    holder.w = w;
    const done = await w.approve(await w.draft());
    expect(done.status).toBe("failed");
    expect(done.error).toMatch(/may or may not have gone out/);
    expect(done.error).not.toMatch(/Nothing was sent/);
  });

  it("press: even a verified report of no press waits for the database before saying nothing was sent", async () => {
    const w = make({ ui: { press: { pressed: false, reason: "the message field changed before send was pressed" } } });
    const done = await w.approve(await w.draft());
    expect(done).toMatchObject({ status: "failed", error: expect.stringMatching(/Nothing was sent/) });
    // The confirm wait ran: the database was polled before the answer.
    expect(w.sleeps.length).toBeGreaterThan(0);
  });
});

describe("safety: only Majed's approval counts", () => {
  it("owner: a real grant presented with another admin as the caller is refused", async () => {
    const w = make({ holdExecute: true });
    const draft = await w.draft();
    await w.approve(draft);
    const ctx = { ...w.grants[0]!, caller: OTHER_ADMIN };
    await expect(w.sendTool.execute(draft.payload, ctx)).rejects.toThrow(/only Majed/);
    expect(w.ui.calls).toEqual([]);
  });
});
