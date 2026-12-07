import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkScreen, fieldHasText, macWhatsAppUi, PermissionError, ScreenSchema, UI_SCRIPTS, whatsappSendUrl, type Screen } from "./ui.js";

const EXPECTED = { chatName: "Parsa", phoneDigits: "905551110001", text: "On my way\nsee you" };
const GOOD: Screen = {
  running: true,
  windowFound: true,
  windowTitle: "WhatsApp",
  fieldInWindow: true,
  focusedRole: "AXTextArea",
  focusedValue: "On my way\nsee you",
  paneHeadings: ["Parsa"],
  paneSendButtons: 1,
  paneHasChatList: false,
};
const check = (patch: Partial<Screen>) => {
  const verdict = checkScreen({ ...GOOD, ...patch }, EXPECTED);
  return verdict.ok ? { ok: true } : verdict;
};

describe("whatsapp ui: checking the screen before send", () => {
  it("screen check: passes when the approved chat is open and the field holds exactly the approved text", () => {
    expect(check({})).toEqual({ ok: true });
    expect(checkScreen(GOOD, EXPECTED)).toEqual({ ok: true, header: { windowTitle: "WhatsApp", paneHeadings: ["Parsa"] } });
  });

  it("screen check: a chat-list heading elsewhere in the window never counts; only the pane's one heading does", () => {
    expect(check({ paneHeadings: ["Chats", "Parsa"] })).toMatchObject({ ok: false, reason: expect.stringMatching(/more than one heading/) });
    expect(check({ paneHeadings: ["Leyla"] })).toMatchObject({ ok: false, reason: "the open chat is not Parsa" });
  });

  it("screen check: a window title naming another chat disagrees with the header", () => {
    expect(check({ windowTitle: "Leyla" })).toMatchObject({ ok: false, reason: expect.stringMatching(/disagree/) });
  });

  it("screen check: refuses a pane that also holds the chat list or search results", () => {
    expect(check({ paneHasChatList: true })).toMatchObject({ ok: false, reason: expect.stringMatching(/chat list or search results/) });
  });

  it("screen check: refuses a message field outside the front window", () => {
    expect(check({ fieldInWindow: false })).toMatchObject({ ok: false });
  });

  it("before opening: a focused field holding text counts as not empty; spaces or no text field do not", () => {
    expect(fieldHasText({ ...GOOD, focusedValue: "half-typed" })).toBe(true);
    expect(fieldHasText({ ...GOOD, focusedValue: "  " })).toBe(false);
    expect(fieldHasText({ ...GOOD, focusedRole: "AXButton", focusedValue: "x" })).toBe(false);
  });

  it("screen check: matches the chat name in the window title, ignoring case, spaces and direction marks", () => {
    expect(check({ windowTitle: "‎ PARSA ", paneHeadings: [] })).toEqual({ ok: true });
  });

  it("screen check: matches an unsaved contact by its formatted number", () => {
    expect(check({ paneHeadings: ["+90 (555) 111-00-01"] })).toEqual({ ok: true });
  });

  it("screen check: matches the chat with yourself, which WhatsApp shows as your name plus (You)", () => {
    expect(check({ paneHeadings: ["Parsa (You)"] })).toEqual({ ok: true });
    expect(check({ paneHeadings: ["Parsa (Work)"] })).toMatchObject({ ok: false });
  });

  it("screen check: a different number is not the chat", () => {
    expect(check({ paneHeadings: ["+90 555 111 00 02"] })).toMatchObject({ ok: false });
  });

  it("screen check: a name that only contains the approved name is not the chat", () => {
    expect(check({ paneHeadings: ["Parsa Office"] })).toMatchObject({ ok: false, reason: "the open chat is not Parsa" });
  });

  it("screen check: refuses text that differs by one character, or by trailing space", () => {
    expect(check({ focusedValue: "On my way\nsee you." })).toMatchObject({ ok: false, reason: expect.stringMatching(/exactly the approved text/) });
    expect(check({ focusedValue: "On my way\nsee you " })).toMatchObject({ ok: false });
  });

  it("screen check: accepts the same text with Windows line endings or another Unicode form", () => {
    expect(check({ focusedValue: "On my way\r\nsee you" })).toEqual({ ok: true });
    const decomposed = { ...EXPECTED, text: "Görüşürüz" };
    expect(checkScreen({ ...GOOD, focusedValue: "Görüşürüz".normalize("NFD") }, decomposed)).toMatchObject({ ok: true });
  });

  it("screen check: refuses when nothing is focused, or the focus is not a text field", () => {
    expect(check({ focusedRole: null })).toMatchObject({ ok: false });
    expect(check({ focusedRole: "AXButton" })).toMatchObject({ ok: false });
  });

  it("screen check: refuses with no send button, or with more than one", () => {
    expect(check({ paneSendButtons: 0 })).toMatchObject({ ok: false });
    expect(check({ paneSendButtons: 2 })).toMatchObject({ ok: false });
  });

  it("screen check: refuses when WhatsApp is closed or has no window", () => {
    expect(check({ running: false })).toMatchObject({ ok: false, reason: "WhatsApp desktop is not running" });
    expect(check({ windowFound: false })).toMatchObject({ ok: false, reason: "WhatsApp's window could not be found" });
  });

  it("screen schema: refuses an answer from the UI script that is not the expected shape", () => {
    expect(ScreenSchema.safeParse({ ...GOOD, paneSendButtons: "1" }).success).toBe(false);
    expect(ScreenSchema.safeParse({ running: true }).success).toBe(false);
  });
});

describe("whatsapp ui: the send link", () => {
  it("send link: carries the number and the text, encoded", () => {
    expect(whatsappSendUrl("905551110001", "a & b\nc")).toBe("whatsapp://send?phone=905551110001&text=a%20%26%20b%0Ac");
  });

  it("send link: refuses anything that is not a plain phone number", () => {
    expect(() => whatsappSendUrl("120363000000000001-group", "x")).toThrow();
    expect(() => whatsappSendUrl("905551110001&text=other", "x")).toThrow();
  });
});

describe("whatsapp ui: errors from the real layer, with a fake command runner", () => {
  const failing = (error: Record<string, unknown>) => macWhatsAppUi({ exec: async () => Promise.reject(Object.assign(new Error(String(error["message"] ?? "Command failed")), error)) });

  it("ui errors: a failed open never quotes the number or the text", async () => {
    const ui = failing({ message: "Command failed: open -b net.whatsapp.WhatsApp whatsapp://send?phone=905551110001&text=the%20vault%20code", stderr: "LSOpenURLsWithRole() failed for whatsapp://send?phone=905551110001&text=the%20vault%20code" });
    const error = await ui.openChat("905551110001", "the vault code").catch((e: unknown) => e);
    expect(String((error as Error).message)).not.toMatch(/905551110001|vault/);
    expect(String((error as Error).message)).toMatch(/could not open the chat/);
  });

  it("ui errors: a failed press never quotes the text it was given", async () => {
    const ui = failing({ message: "Command failed: osascript -l JavaScript -e ... the vault code", stderr: "execution error: Error: the vault code (-2700)" });
    const error = await ui.pressSend("the vault code", { windowTitle: null, paneHeadings: [] }, Date.now() + 30_000).catch((e: unknown) => e);
    expect(String((error as Error).message)).not.toMatch(/vault/);
  });

  it("press: the press script is given the deadline as an argument, and its check sits right before the press", async () => {
    const seen: string[][] = [];
    const ui = macWhatsAppUi({ exec: async (_file, args) => (seen.push([...args]), { stdout: '{"pressed":false,"reason":"x"}' }) });
    await ui.pressSend("hi", { windowTitle: null, paneHeadings: ["Parsa"] }, 1_765_000_000_000);
    expect(seen[0]?.slice(-3)).toEqual(["hi", JSON.stringify({ windowTitle: null, paneHeadings: ["Parsa"] }), "1765000000000"]);
    const script = UI_SCRIPTS.PRESS_SEND_SCRIPT;
    expect(script.indexOf("Date.now() > deadline")).toBeGreaterThan(-1);
    expect(script.indexOf("Date.now() > deadline")).toBeLessThan(script.indexOf(".perform()"));
    expect(script.slice(script.indexOf("Date.now() > deadline"), script.indexOf(".perform()"))).not.toMatch(/scan\(|snapshot\(/);
  });

  it("ui errors: -1743 is the Automation permission, not a broken script", async () => {
    const ui = failing({ stderr: "execution error: Not authorized to send Apple events to System Events. (-1743)" });
    const error = await ui.readScreen().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PermissionError);
    expect((error as PermissionError).kind).toBe("automation");
  });

  it("ui errors: -1719 is the Accessibility permission", async () => {
    const ui = failing({ stderr: "execution error: System Events got an error: osascript is not allowed assistive access. (-1719)" });
    const error = await ui.readScreen().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PermissionError);
    expect((error as PermissionError).kind).toBe("accessibility");
  });
});

describe.skipIf(process.platform !== "darwin")("whatsapp ui: the scripts", () => {
  it("ui scripts: each one compiles as JavaScript for Automation (compiled only, never run)", () => {
    const dir = mkdtempSync(join(tmpdir(), "wa-jxa-"));
    for (const [name, script] of Object.entries(UI_SCRIPTS)) {
      expect(() => execFileSync("osacompile", ["-l", "JavaScript", "-o", join(dir, `${name}.scpt`), "-e", script], { stdio: "pipe" }), name).not.toThrow();
    }
  });
});
