import { fakeContext, OWNER } from "@assistant/mcp-server/testing";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LEDGER_DIR, readLedger } from "./send.js";
import { PARSA } from "./testing/fixture-db.js";
import { sendWorld, type SendWorldOptions } from "./testing/send-world.js";
import { HelperMismatchError, HelperMissingError } from "./ui.js";

let world: ReturnType<typeof sendWorld> | undefined;
afterEach(() => world?.close());
const make = (options: SendWorldOptions = {}) => (world = sendWorld(options));

describe("whatsapp_draft_send: the draft", () => {
  it("whatsapp_draft_send: returns a pending draft with the chat, the number and the exact text on the card", async () => {
    const w = make();
    const draft = await w.draft({ chat: "Parsa", text: "  On my way\r\nsee you  " });
    expect(draft).toMatchObject({ status: "pending", privacy: "private", payload: { chatJid: PARSA, chatName: "Parsa", text: "On my way\nsee you" } });
    expect(draft.preview.title).toBe("Send on WhatsApp to Parsa");
    expect(draft.preview.body).toBe("On my way\nsee you");
    expect(draft.preview.fields?.find((f) => f.label === "Number")?.value).toBe("+905551110001");
    expect(draft.preview.fields?.find((f) => f.label === "Chat")?.value).toBe("Parsa");
  });

  it("whatsapp_draft_send: refuses a group chat and drafts nothing", async () => {
    const w = make();
    const result = await w.gateway.call("whatsapp_draft_send", { chat: "Sales team", text: "hi" }, fakeContext());
    expect(result).toMatchObject({ ok: false, error: { code: "tool_failed" } });
    expect(JSON.stringify(result)).toMatch(/group chat/);
    expect(await w.store.list()).toEqual([]);
  });

  it("whatsapp_draft_send: refuses a name that matches several chats instead of picking one", async () => {
    const w = make();
    const result = await w.gateway.call("whatsapp_draft_send", { chat: "a", text: "hi" }, fakeContext());
    expect(JSON.stringify(result)).toMatch(/It could be: .*Ask Majed which one/);
    expect(await w.store.list()).toEqual([]);
  });

  it("whatsapp_draft_send: refuses a message that is only spaces", async () => {
    const w = make();
    const result = await w.gateway.call("whatsapp_draft_send", { chat: "Parsa", text: "   " }, fakeContext());
    expect(result).toMatchObject({ ok: false });
    expect(await w.store.list()).toEqual([]);
  });

  it("whatsapp_draft_send: Majed editing the payload to a group chat is refused", async () => {
    const w = make();
    const draft = await w.draft();
    await expect(w.gateway.edit(draft.id, OWNER, { chatJid: "120363000000000001@g.us", chatName: "Sales team", text: "hi" })).rejects.toThrow();
  });
});

describe("whatsapp_draft_send: who it is for", () => {
  it("whatsapp_draft_send: a name that is only part of one chat's name is refused with the candidates, not picked", async () => {
    const w = make();
    w.fixture.addChat({ jid: "905551110077@s.whatsapp.net", name: "Alican Yilmaz" });
    const result = await w.gateway.call("whatsapp_draft_send", { chat: "Ali", text: "hi" }, fakeContext());
    expect(result).toMatchObject({ ok: false });
    expect(JSON.stringify(result)).toMatch(/Alican Yilmaz/);
    expect(JSON.stringify(result)).toMatch(/which one/i);
    expect(await w.store.list()).toEqual([]);
  });

  it("whatsapp_draft_send: two chats named exactly the same are refused even when many newer chats contain the name", async () => {
    const w = make();
    w.fixture.addChat({ jid: "905550000020@s.whatsapp.net", name: "Ali", at: "2026-12-01T08:00:00Z" });
    ["Alice", "Natalie", "Khalil", "Salih", "Alican"].forEach((name, i) =>
      w.fixture.addChat({ jid: `90555000003${i}@s.whatsapp.net`, name, at: `2026-12-03T0${i + 1}:00:00Z` }),
    );
    w.fixture.addChat({ jid: "905550000010@s.whatsapp.net", name: "Ali", at: "2026-12-04T07:00:00Z" });
    const result = await w.gateway.call("whatsapp_draft_send", { chat: "Ali", text: "hi" }, fakeContext());
    expect(result).toMatchObject({ ok: false });
    expect(JSON.stringify(result)).toMatch(/which one/i);
    expect(await w.store.list()).toEqual([]);
  });

  it("whatsapp_draft_send: the exact name matches regardless of case and accents", async () => {
    const w = make();
    w.fixture.addChat({ jid: "905551110078@s.whatsapp.net", name: "Görkem" });
    expect((await w.draft({ chat: "PARSA", text: "hi" })).payload).toMatchObject({ chatName: "Parsa" });
    expect((await w.draft({ chat: "görkem", text: "hi" })).payload).toMatchObject({ chatName: "Görkem" });
  });

  it("whatsapp_draft_send: a chat stored under a privacy id (@lid) is refused as such, not called a group", async () => {
    const w = make();
    w.fixture.addChat({ jid: "123456789012345@lid", name: "Deniz" });
    const result = await w.gateway.call("whatsapp_draft_send", { chat: "Deniz", text: "hi" }, fakeContext());
    expect(JSON.stringify(result)).toMatch(/privacy id/);
    expect(JSON.stringify(result)).not.toMatch(/group/i);
  });
});

describe("whatsapp_draft_send: an approved send", () => {
  it("approved send: opens the chat with the approved number and text, presses send once and confirms the database row", async () => {
    const w = make();
    const draft = await w.draft({ chat: "Parsa", text: "On my way" });
    const done = await w.approve(draft);
    expect(done.status).toBe("executed");
    expect(done.result).toMatchObject({ sent: true, chat: "Parsa", messageId: expect.any(Number) });
    expect(w.ui.opened).toEqual([{ phone: "905551110001", text: "On my way" }]);
    expect(w.ui.presses).toEqual(["On my way"]);
    expect(readLedger(w.dataDir, draft.id)).toMatchObject({ outcome: "sent", messageId: (done.result as { messageId: number }).messageId });
  });

  it("approved send: the order is permission, app, open, read the screen, press", async () => {
    const w = make();
    await w.approve(await w.draft());
    expect(w.ui.calls).toEqual(["accessibilityAllowed", "running", "readScreen", "openChat", "readScreen", "pressSend"]);
  });

  it("approved send: waits for the chat to finish opening before checking the screen", async () => {
    let reads = 0;
    const w = make({ ui: { screen: (opened) => (++reads < 2 ? { focusedValue: null } : { focusedValue: opened?.text ?? null }) } });
    expect((await w.approve(await w.draft())).status).toBe("executed");
    expect(w.ui.calls.filter((c) => c === "readScreen")).toHaveLength(3);
    expect(w.ui.presses).toHaveLength(1);
  });

  it("approved send: accepts the chat shown by its number when the contact has no saved name", async () => {
    const w = make({ ui: { title: "‪+90 555 111 00 01‬" } });
    expect((await w.approve(await w.draft())).status).toBe("executed");
  });
});

describe("whatsapp_draft_send: stops and says what happened", () => {
  const failsWith = async (options: SendWorldOptions, pattern: RegExp, pressed = 0) => {
    const w = make(options);
    const done = await w.approve(await w.draft());
    expect(done.status).toBe("failed");
    expect(done.error).toMatch(pattern);
    expect(w.ui.presses).toHaveLength(pressed);
    return { w, done };
  };

  it("stop: WhatsApp desktop not running, before opening anything", async () => {
    const { w } = await failsWith({ ui: { running: false } }, /Stopped before sending: WhatsApp desktop is not running.*Nothing was sent/);
    expect(w.ui.opened).toEqual([]);
  });

  it("stop: Accessibility permission missing, naming the send helper that needs it, never node", async () => {
    const { w, done } = await failsWith({ ui: { accessibility: false } }, /Accessibility permission is missing for the WhatsApp send helper \(WhatsAppSendHelper\)/);
    expect(done.error).not.toContain(process.execPath);
    expect(w.ui.opened).toEqual([]);
  });

  it("stop: WHATSAPP_SEND_HELPER_PATH pointing at another app (not the helper's bundle id) stops without sending", async () => {
    const { w } = await failsWith(
      { ui: { throwOn: "accessibilityAllowed", throwError: new HelperMismatchError() } },
      /Stopped before sending: the app at the send helper path is not WhatsAppSendHelper/,
    );
    expect(w.ui.opened).toEqual([]);
  });

  it("stop: the send helper is not built, so it stops without sending and says how to build it", async () => {
    const { w } = await failsWith({ ui: { throwOn: "accessibilityAllowed", throwError: new HelperMissingError() } }, /Stopped before sending: the WhatsApp send helper is not built; run helpers\/whatsapp-send\/build\.sh/);
    expect(w.ui.opened).toEqual([]);
  });

  it("stop: the window shows another chat", async () => {
    await failsWith({ ui: { title: "Leyla" } }, /the open chat is not Parsa/);
  });

  it("stop: a chat whose name only contains the approved name is not the approved chat", async () => {
    await failsWith({ ui: { title: "Parsa's mum" } }, /the open chat is not Parsa/);
  });

  it("stop: the message field holds different text", async () => {
    await failsWith({ ui: { screen: () => ({ focusedValue: "On my way!!" }) } }, /does not hold exactly the approved text/);
  });

  it("stop: the focused element is not a text field", async () => {
    await failsWith({ ui: { screen: () => ({ focusedRole: "AXButton" }) } }, /message field is not the focused element/);
  });

  it("stop: the send button is not found", async () => {
    await failsWith({ ui: { screen: () => ({ paneSendButtons: 0 }) } }, /send button was not found/);
  });

  it("stop: two send buttons, so which to press is unclear", async () => {
    await failsWith({ ui: { screen: () => ({ paneSendButtons: 2 }) } }, /more than one send button/);
  });

  it("stop: the window cannot be found", async () => {
    await failsWith({ ui: { windowFound: false } }, /window could not be found/);
  });

  it("stop: the UI layer refuses to press because the field changed at the last moment", async () => {
    await failsWith({ ui: { press: { pressed: false, reason: "the message field changed before send was pressed" } } }, /field changed before send was pressed/);
  });

  it("stop: opening the chat fails", async () => {
    await failsWith({ ui: { throwOn: "openChat" } }, /Stopped before sending: fake openChat broke/);
  });

  it("stop: reading the screen fails", async () => {
    await failsWith({ ui: { throwOn: "readScreen" } }, /Stopped before sending: fake readScreen broke/);
  });

  it("stop: no UI layer at all, as in a package built without the real one", async () => {
    await failsWith({ noUi: true }, /sending is not set up/);
  });

  it("unconfirmed: send pressed but no row appears, reported as failed and not retried", async () => {
    const { w } = await failsWith({ confirm: "none" }, /Send was pressed, but no matching outgoing message appeared.*not retried/, 1);
    expect(w.ui.calls.filter((c) => c === "pressSend")).toHaveLength(1);
    expect(readLedger(w.dataDir, (await w.store.list())[0]!.id)?.outcome).toBe("unconfirmed");
  });

  it("unconfirmed: a new row with different text does not count", async () => {
    await failsWith({ confirm: "other-text" }, /no matching outgoing message/, 1);
  });

  it("unconfirmed: a row in another chat does not count", async () => {
    await failsWith({ confirm: "other-chat" }, /no matching outgoing message/, 1);
  });

  it("unconfirmed: a row dated before the send started does not count", async () => {
    await failsWith({ confirm: "old-row" }, /no matching outgoing message/, 1);
  });

  it("unconfirmed: an old message with the same text, already in the chat, does not count", async () => {
    const w = make({ confirm: "none" });
    w.fixture.addMessage({ chat: PARSA, text: "On my way", at: "2026-12-05T08:59:59.000Z", fromMe: true });
    const done = await w.approve(await w.draft());
    expect(done.status).toBe("failed");
  });
});

describe("whatsapp_draft_send: the ledger", () => {
  it("ledger: keeps ids and outcomes only, never the text or the chat", async () => {
    const w = make();
    await w.approve(await w.draft({ chat: "Parsa", text: "the vault code is quokka" }));
    const files = readdirSync(join(w.dataDir, LEDGER_DIR)).map((f) => readFileSync(join(w.dataDir, LEDGER_DIR, f), "utf8"));
    expect(files).toHaveLength(1);
    expect(files.join()).not.toMatch(/vault|quokka|Parsa|905551110001/);
  });
});

describe("whatsapp send doctor", () => {
  const line = async (w: ReturnType<typeof sendWorld>, name: string) => w.pkg.doctor?.find((d) => d.name === name)?.run();

  it("send doctor: all ok with WhatsApp installed, permission granted and its window found", async () => {
    const w = make();
    expect(await line(w, "whatsapp send app")).toMatchObject({ status: "ok" });
    expect(await line(w, "whatsapp send permission")).toMatchObject({ status: "ok" });
    expect(await line(w, "whatsapp send window")).toMatchObject({ status: "ok" });
  });

  it("send doctor: warns with the fix when the helper lacks the Accessibility permission, naming the helper and never node", async () => {
    const w = make({ ui: { accessibility: false } });
    const result = await line(w, "whatsapp send permission");
    expect(result).toMatchObject({ status: "skip" });
    expect(result?.detail).toMatch(/^WARNING: WhatsAppSendHelper does not have the Accessibility permission/);
    expect(result?.fix).toMatch(/Privacy & Security > Accessibility/);
    expect(result?.fix).toMatch(/WhatsAppSendHelper/);
    expect(`${result?.detail} ${result?.fix}`).not.toContain(process.execPath);
    expect(await line(w, "whatsapp send window")).toMatchObject({ status: "skip", detail: expect.stringMatching(/needs the Accessibility permission/) });
  });

  it("send doctor: not trusted after a rebuild: says to remove WhatsAppSendHelper with the minus button first, then add and allow it again", async () => {
    const w = make({ ui: { accessibility: false } });
    const result = await line(w, "whatsapp send permission");
    expect(`${result?.detail} ${result?.fix}`).toMatch(/still listed and on/);
    expect(result?.fix).toMatch(/remove WhatsAppSendHelper with the minus button, then add it again/i);
  });

  it("send doctor: the port line is ok when this brain holds the helper's port", async () => {
    const w = make();
    await w.steps.listen();
    expect(await line(w, "whatsapp send port")).toMatchObject({ status: "ok" });
  });

  it("send doctor: in the brain, the port line takes the port again when the brain does not hold it", async () => {
    const w = make();
    expect(w.steps.listening).toBe(false);
    expect(await line(w, "whatsapp send port")).toMatchObject({ status: "ok", detail: expect.stringMatching(/This brain holds/) });
    expect(w.steps.listening).toBe(true);
  });

  it("send doctor: in pnpm run doctor, the port line only reports who holds the port and never takes it", async () => {
    const w = make({ role: "doctor", portOwner: async () => ({ pid: 777, brain: true }) });
    expect(await line(w, "whatsapp send port")).toMatchObject({ status: "ok", detail: expect.stringMatching(/the brain \(pid 777\)/) });
    expect(w.steps.listening).toBe(false);
  });

  it("send doctor: the port line names the pid of another program holding the helper's port", async () => {
    const w = make({ role: "doctor", portOwner: async () => ({ pid: 4242, brain: false }) });
    const result = await line(w, "whatsapp send port");
    expect(result?.detail).toMatch(/^WARNING: .*held by another program \(pid 4242\)/);
  });

  it("send doctor: the port line is ok when the brain under launchd holds it (pnpm run doctor while the brain runs)", async () => {
    const w = make({ role: "doctor", portOwner: async () => ({ pid: 777, brain: true }) });
    expect(await line(w, "whatsapp send port")).toMatchObject({ status: "ok", detail: expect.stringMatching(/the brain \(pid 777\)/) });
  });

  it("send doctor: the port line runs with sending off too, since the brain holds the port either way", async () => {
    const w = make({ role: "doctor", enabled: false, portOwner: async () => ({ pid: 4242, brain: false }) });
    expect((await line(w, "whatsapp send port"))?.detail).toMatch(/pid 4242/);
  });

  it("send doctor: sending off says it does not disarm the helper, and that switching off its Accessibility does", async () => {
    const w = make({ enabled: false });
    const result = await line(w, "whatsapp send");
    expect(`${result?.detail} ${result?.fix}`).toMatch(/does not disarm the helper/);
    expect(`${result?.detail} ${result?.fix}`).toMatch(/switch WhatsAppSendHelper off in System Settings > Privacy & Security > Accessibility/);
  });

  it("send doctor: says the helper is not built and how to build it and allow it", async () => {
    const w = make({ ui: { throwOn: "accessibilityAllowed", throwError: new HelperMissingError() } });
    const result = await line(w, "whatsapp send permission");
    expect(result?.detail).toMatch(/^WARNING: The WhatsApp send helper is not built/);
    expect(result?.fix).toMatch(/helpers\/whatsapp-send\/build\.sh/);
    expect(result?.fix).toMatch(/WhatsAppSendHelper/);
  });

  it("send doctor: with the permission, says only the helper holds it, and that node needs none", async () => {
    const w = make();
    const result = await line(w, "whatsapp send permission");
    expect(result).toMatchObject({ status: "ok", detail: expect.stringMatching(/WhatsAppSendHelper/) });
    expect(result?.detail).toMatch(/remove node/i);
  });

  it("send doctor: warns when WhatsApp desktop is not installed", async () => {
    const w = make({ ui: { installed: false } });
    expect(await line(w, "whatsapp send app")).toMatchObject({ status: "skip", detail: expect.stringMatching(/^WARNING: WhatsApp desktop is not installed/), fix: expect.stringMatching(/App Store/) });
  });

  it("send doctor: warns when WhatsApp is open but its window cannot be found", async () => {
    const w = make({ ui: { windowFound: false } });
    expect(await line(w, "whatsapp send window")).toMatchObject({ status: "skip", detail: expect.stringMatching(/^WARNING: .*window cannot be found/) });
  });

  it("send doctor: the dry check never opens a chat or presses anything", async () => {
    const w = make();
    for (const check of w.pkg.doctor ?? []) await check.run();
    expect(w.ui.opened).toEqual([]);
    expect(w.ui.presses).toEqual([]);
    expect(w.ui.calls).not.toContain("readScreen");
  });

  it("send doctor: says sending is off when the package has no UI layer", async () => {
    const w = make({ noUi: true });
    expect(await line(w, "whatsapp send permission")).toMatchObject({ status: "skip", detail: expect.stringMatching(/Sending is off/) });
  });
});
