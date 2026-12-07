/**
 * Every step that touches WhatsApp desktop's screen lives in this file: opening
 * a chat with `whatsapp://send`, reading what the window shows through the
 * macOS Accessibility API, and pressing the send button. WhatsApp's window is
 * not an official API, so an update can change it; when it does, the fix is
 * here only (the labels, the roles and the scripts below).
 *
 * The rest of the package only sees the `WhatsAppUi` interface, and tests use
 * a fake (testing/fake-ui.ts). Nothing here reads or writes WhatsApp's database.
 *
 * Only the brain's real package (`createToolPackage`) gets `macWhatsAppUi()`,
 * and only an approved draft ever calls `openChat` or `pressSend` (send.ts).
 *
 * What counts as "the open chat": the conversation pane is the nearest
 * container around the focused message field that holds a heading. Its one
 * heading (or, when it has none, the window title) must be the approved chat.
 * The send button must be in that same pane, and the field in WhatsApp's front
 * window. Headings anywhere else, such as the chat list, never count, and a
 * pane that also holds the chat list or search results is refused outright.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";

export const WHATSAPP_BUNDLE_ID = "net.whatsapp.WhatsApp";
export const WHATSAPP_APP_PATHS = ["/Applications/WhatsApp.app", join(homedir(), "Applications/WhatsApp.app")];
/** What the send button is called, by the Mac's language. Matched exactly against its title and its description. */
export const SEND_BUTTON_LABELS = ["Send", "Gönder", "إرسال"];
/** Roles the message field can have. */
const TEXT_ROLES = new Set(["AXTextArea", "AXTextField"]);
/**
 * Headings that mark the chat list or search results, by the Mac's language. A pane holding one of them,
 * a search field, or more than one list or table (the conversation has one, for its messages) is not the
 * conversation alone.
 */
export const CHAT_LIST_HEADINGS = ["Chats", "Search results", "Sohbetler", "Arama sonuçları", "الدردشات", "نتائج البحث"];
/** At most this many elements are looked at per container, so a huge chat list cannot stall a send. */
const MAX_ELEMENTS = 3000;

// ── What the screen shows ───────────────────────────────────────────────────

export const ScreenSchema = z.object({
  running: z.boolean(),
  windowFound: z.boolean(),
  /** The title of WhatsApp's front window. */
  windowTitle: z.string().max(500).nullable(),
  /** The focused element sits inside that front window. */
  fieldInWindow: z.boolean(),
  /** The element with keyboard focus: after `whatsapp://send`, the message field holding the text. */
  focusedRole: z.string().max(100).nullable(),
  focusedValue: z.string().max(70_000).nullable(),
  /** Headings in the conversation pane around the focused field. Exactly one is expected: the open chat's name. */
  paneHeadings: z.array(z.string().max(500)).max(300),
  /** Buttons with a send label in that same pane. Exactly one is expected. */
  paneSendButtons: z.number().int().min(0),
  /** That same pane also holds the chat list or search results (a search field, a chat-list heading, or several lists). */
  paneHasChatList: z.boolean(),
});
export type Screen = z.infer<typeof ScreenSchema>;

/** What the press step must still see when it presses: the header that was checked. */
export interface PaneHeader {
  windowTitle: string | null;
  paneHeadings: string[];
}

export const PressSchema = z.object({ pressed: z.boolean(), reason: z.string().max(300).optional() });
export type PressResult = z.infer<typeof PressSchema>;

/** A macOS permission is missing for the process that runs the scripts. */
export class PermissionError extends Error {
  constructor(readonly kind: "accessibility" | "automation") {
    super(kind === "accessibility" ? "the Accessibility permission is missing" : "the Automation permission to control System Events is missing");
    this.name = "PermissionError";
  }
}

export interface WhatsAppUi {
  /** WhatsApp desktop is installed on this Mac. */
  installed(): Promise<boolean>;
  running(): Promise<boolean>;
  /** This process may use the Accessibility API (System Settings > Privacy & Security > Accessibility). */
  accessibilityAllowed(): Promise<boolean>;
  /** The doctor's dry check: WhatsApp's window can be found. Opens and presses nothing. */
  windowFound(): Promise<boolean>;
  /** Opens the chat with this number in WhatsApp desktop, with the text typed into the message field. Does not send. */
  openChat(phoneDigits: string, text: string): Promise<void>;
  readScreen(): Promise<Screen>;
  /**
   * Presses the pane's send button, but only if the field is still in the front window, still holds exactly
   * `expectedText`, the header is still exactly `header`, and the pane has exactly one send button and no chat
   * list. It does not press after `pressBy` (epoch ms), checked right before pressing.
   */
  pressSend(expectedText: string, header: PaneHeader, pressBy: number): Promise<PressResult>;
}

// ── Checking the screen against the approved draft ──────────────────────────

export interface ExpectedChat {
  /** WhatsApp's own name for the chat, from its database. */
  chatName: string;
  phoneDigits: string;
  text: string;
}

/** Direction marks and the like, which WhatsApp puts around names and numbers. */
const INVISIBLE = /[‎‏‪-‮⁦-⁩﻿]/g;
export const normalName = (s: string) => s.replace(INVISIBLE, "").normalize("NFC").replace(/\s+/g, " ").trim().toLowerCase();
/** Text compares exactly, apart from Unicode normalisation and line endings. */
export const sameText = (a: string, b: string) => a.replace(/\r\n?/g, "\n").normalize("NFC") === b.replace(/\r\n?/g, "\n").normalize("NFC");

/** WhatsApp marks the chat with yourself by adding "(You)" to your name, in the Mac's language. */
const SELF_SUFFIX = /\s*\((?:you|sen|siz|أنت)\)$/u;

/** The whole header is the chat: equal names (or the self-chat mark), or the same number. Never a part of it. */
function isTheChat(candidate: string, expected: ExpectedChat): boolean {
  const name = normalName(candidate);
  if (name.length === 0) return false;
  const want = normalName(expected.chatName);
  if (name === want || name.replace(SELF_SUFFIX, "") === want) return true;
  // An unsaved number shows as the number, formatted: "+90 555 111 00 01".
  return /^[+\d\s().-]+$/.test(name) && name.replace(/\D/g, "") === expected.phoneDigits;
}

const isTextField = (screen: Screen) => screen.focusedRole !== null && TEXT_ROLES.has(screen.focusedRole);

/** Before opening: the focused message field already holds something (Majed's own typing, or an earlier send). */
export function fieldHasText(screen: Screen): boolean {
  return isTextField(screen) && screen.focusedValue !== null && screen.focusedValue.trim().length > 0;
}

/** Whether the screen is safe to press send on: the approved chat is open and the field holds exactly the approved text. */
export function checkScreen(screen: Screen, expected: ExpectedChat): { ok: true; header: PaneHeader } | { ok: false; reason: string } {
  if (!screen.running) return { ok: false, reason: "WhatsApp desktop is not running" };
  if (!screen.windowFound) return { ok: false, reason: "WhatsApp's window could not be found" };
  if (!screen.fieldInWindow) return { ok: false, reason: "the message field is not in WhatsApp's front window" };
  if (screen.paneHasChatList) {
    return { ok: false, reason: "the pane around the message field also holds the chat list or search results, so the open chat cannot be confirmed" };
  }

  const title = screen.windowTitle;
  const genericTitle = title === null || ["", "whatsapp"].includes(normalName(title));
  if (screen.paneHeadings.length > 1) {
    return { ok: false, reason: "the conversation pane has more than one heading, so the open chat cannot be confirmed" };
  }
  const heading = screen.paneHeadings[0];
  if (heading !== undefined) {
    if (!isTheChat(heading, expected)) return { ok: false, reason: `the open chat is not ${expected.chatName}` };
    if (!genericTitle && title !== null && !isTheChat(title, expected)) return { ok: false, reason: "the window title and the chat header disagree" };
  } else if (genericTitle || title === null || !isTheChat(title, expected)) {
    return { ok: false, reason: `the open chat could not be confirmed as ${expected.chatName}` };
  }

  if (!isTextField(screen)) {
    return { ok: false, reason: `the message field is not the focused element (focused: ${screen.focusedRole ?? "nothing"})` };
  }
  if (screen.focusedValue === null || !sameText(screen.focusedValue, expected.text)) {
    return { ok: false, reason: "the message field does not hold exactly the approved text" };
  }
  if (screen.paneSendButtons !== 1) {
    return { ok: false, reason: screen.paneSendButtons === 0 ? "the send button was not found beside the message field" : "more than one send button was found" };
  }
  return { ok: true, header: { windowTitle: title, paneHeadings: [...screen.paneHeadings] } };
}

/** The link that opens a chat with the text typed in. Only for a person's chat: WhatsApp has none for groups. */
export function whatsappSendUrl(phoneDigits: string, text: string): string {
  if (!/^\d{6,15}$/.test(phoneDigits)) throw new Error("a WhatsApp send link needs a phone number of 6 to 15 digits");
  return `whatsapp://send?phone=${phoneDigits}&text=${encodeURIComponent(text)}`;
}

// ── The real thing, on this Mac ─────────────────────────────────────────────

/** Runs a program without a shell. Replaced in tests, so they never run `open` or `osascript`. */
export type Exec = (file: string, args: readonly string[], options: { timeout: number; maxBuffer: number }) => Promise<{ stdout: string }>;
const realExec: Exec = async (file, args, options) => {
  const { stdout } = await promisify(execFile)(file, [...args], options);
  return { stdout: String(stdout) };
};

/**
 * Runs a JavaScript for Automation script; arguments go in as argv, never into the script text. Errors keep
 * only an error code: Node's message repeats the command line, which holds the message text.
 */
async function jxa(exec: Exec, script: string, args: string[] = [], timeoutMs = 15_000): Promise<unknown> {
  let stdout: string;
  try {
    ({ stdout } = await exec("osascript", ["-l", "JavaScript", "-e", script, ...args], { timeout: timeoutMs, maxBuffer: 4_000_000 }));
  } catch (error) {
    const e = (error ?? {}) as { stderr?: unknown; killed?: unknown; signal?: unknown };
    const stderr = typeof e.stderr === "string" ? e.stderr : "";
    if (/-1743|not authori[sz]ed to send apple events/i.test(stderr)) throw new PermissionError("automation");
    if (/assistive access|-1719|-25211/i.test(stderr)) throw new PermissionError("accessibility");
    if (e.killed === true || (typeof e.signal === "string" && e.signal.length > 0)) throw new Error("the WhatsApp UI script timed out");
    const code = /\((-?\d{1,6})\)\s*$/m.exec(stderr)?.[1];
    throw new Error(`the WhatsApp UI script failed${code ? ` (error ${code})` : ""}`);
  }
  try {
    return JSON.parse(stdout.trim());
  } catch {
    throw new Error("the WhatsApp UI script gave an answer that is not JSON");
  }
}

/** Shared by the scripts: the WhatsApp process, the front window, and the pane around the focused field. */
const SCRIPT_HELPERS = `
var BUNDLE = ${JSON.stringify(WHATSAPP_BUNDLE_ID)};
var SEND_LABELS = ${JSON.stringify(SEND_BUTTON_LABELS)};
var MAX_ELEMENTS = ${MAX_ELEMENTS};
var CHAT_LIST_HEADINGS = ${JSON.stringify(CHAT_LIST_HEADINGS)};
var LIST_ROLES = ["AXTable", "AXOutline", "AXList", "AXGrid"];
function isPermission(e) { return /assistive|-1719|-25211|-1743|not authori[sz]ed/i.test(String(e && e.message || e)); }
function guard(f) { try { return f(); } catch (e) { if (isPermission(e)) throw e; return null; } }
function whatsapp() {
  var se = Application("System Events");
  var procs = se.processes.whose({ bundleIdentifier: BUNDLE });
  return procs.length === 0 ? null : procs[0];
}
function attr(el, name) { return guard(function () { return el.attributes.byName(name).value(); }); }
function key(el) {
  return JSON.stringify([guard(function () { return el.name(); }), guard(function () { return el.position(); }), guard(function () { return el.size(); })]);
}
function scan(el) {
  var headings = [], sendButtons = [], lists = 0, chatList = false;
  var all = guard(function () { return el.entireContents(); }) || [];
  for (var i = 0; i < all.length && i < MAX_ELEMENTS; i++) {
    var item = all[i];
    var role = guard(function () { return item.role(); });
    if (role === "AXHeading") {
      var h = guard(function () { return item.name(); }) || guard(function () { return item.description(); }) || guard(function () { return item.value(); });
      if (typeof h === "string" && h.length > 0 && headings.length < 300) headings.push(h.slice(0, 500));
      if (typeof h === "string" && CHAT_LIST_HEADINGS.indexOf(h.trim()) >= 0) chatList = true;
    } else if (LIST_ROLES.indexOf(role) >= 0) {
      lists++;
    } else if (role === "AXSearchField" || (role === "AXTextField" && guard(function () { return item.subrole(); }) === "AXSearchField")) {
      chatList = true;
    } else if (role === "AXButton") {
      var name = guard(function () { return item.name(); }) || "";
      var desc = guard(function () { return item.description(); }) || "";
      if (SEND_LABELS.indexOf(name) >= 0 || SEND_LABELS.indexOf(desc) >= 0) sendButtons.push(item);
    }
  }
  return { headings: headings, sendButtons: sendButtons, chatList: chatList || lists > 1 };
}
function snapshot(p) {
  var out = { running: true, windowFound: false, windowTitle: null, fieldInWindow: false, focusedRole: null, focusedValue: null, paneHeadings: [], paneSendButtons: 0, paneHasChatList: false };
  var win = attr(p, "AXFocusedWindow");
  if (!win) {
    var wins = guard(function () { return p.windows(); }) || [];
    if (wins.length === 0) return { out: out, buttons: [] };
    win = wins[0];
  }
  out.windowFound = true;
  out.windowTitle = guard(function () { return win.name(); });
  var f = attr(p, "AXFocusedUIElement");
  if (!f) return { out: out, buttons: [] };
  out.focusedRole = guard(function () { return f.role(); });
  var v = guard(function () { return f.value(); });
  out.focusedValue = typeof v === "string" ? v : null;
  var winKey = key(win), node = f, pane = null, topScan = null;
  for (var depth = 0; depth < 40; depth++) {
    var parent = attr(node, "AXParent");
    if (!parent) break;
    if (guard(function () { return parent.role(); }) === "AXWindow") { out.fieldInWindow = key(parent) === winKey; break; }
    if (!pane) {
      var s = scan(parent);
      topScan = s;
      if (s.headings.length > 0) pane = s;
    }
    node = parent;
  }
  var use = out.fieldInWindow ? (pane || topScan) : null;
  if (!use) return { out: out, buttons: [] };
  out.paneHeadings = use.headings;
  out.paneSendButtons = use.sendButtons.length;
  out.paneHasChatList = use.chatList;
  return { out: out, buttons: use.sendButtons };
}
`;

const READ_SCREEN_SCRIPT = `${SCRIPT_HELPERS}
function run() {
  var p = whatsapp();
  if (!p) return JSON.stringify({ running: false, windowFound: false, windowTitle: null, fieldInWindow: false, focusedRole: null, focusedValue: null, paneHeadings: [], paneSendButtons: 0, paneHasChatList: false });
  return JSON.stringify(snapshot(p).out);
}`;

const PRESS_SEND_SCRIPT = `${SCRIPT_HELPERS}
function norm(t) { return String(t).replace(/\\r\\n?/g, "\\n").normalize("NFC"); }
function no(reason) { return JSON.stringify({ pressed: false, reason: reason }); }
function run(argv) {
  var expected = norm(argv[0]);
  var header = JSON.parse(argv[1]);
  var deadline = Number(argv[2]);
  var p = whatsapp();
  if (!p) return no("WhatsApp desktop is not running");
  var s = snapshot(p);
  if (!s.out.fieldInWindow) return no("the message field is no longer in WhatsApp's front window");
  if (s.out.paneHasChatList) return no("the pane around the message field holds the chat list or search results");
  if (s.out.focusedValue === null || norm(s.out.focusedValue) !== expected) return no("the message field changed before send was pressed");
  if (s.out.windowTitle !== header.windowTitle || JSON.stringify(s.out.paneHeadings) !== JSON.stringify(header.paneHeadings)) {
    return no("the open chat changed before send was pressed");
  }
  if (s.buttons.length !== 1) return no(s.buttons.length === 0 ? "the send button was not found beside the message field" : "more than one send button was found");
  var button = s.buttons[0];
  // Last check before pressing: the scan above can be slow, and a press after the deadline is not made.
  if (!(deadline > 0) || Date.now() > deadline) return no("the send deadline passed before send was pressed");
  button.actions.byName("AXPress").perform();
  return JSON.stringify({ pressed: true });
}`;

const WINDOW_FOUND_SCRIPT = `${SCRIPT_HELPERS}
function run() {
  var p = whatsapp();
  return JSON.stringify({ found: p !== null && p.windows().length > 0 });
}`;

const TRUSTED_SCRIPT = `ObjC.import("ApplicationServices");
function run() { return JSON.stringify({ trusted: $.AXIsProcessTrusted() === true }); }`;

/** The scripts, for the test that compiles them (without running them). */
export const UI_SCRIPTS = { READ_SCREEN_SCRIPT, PRESS_SEND_SCRIPT, WINDOW_FOUND_SCRIPT, TRUSTED_SCRIPT } as const;

export async function whatsAppDesktopRunning(exec: Exec = realExec): Promise<boolean> {
  try {
    await exec("pgrep", ["-x", "WhatsApp"], { timeout: 5_000, maxBuffer: 100_000 });
    return true;
  } catch {
    return false;
  }
}

/** The real UI layer: `open`, `osascript` and System Events, on this Mac. */
export function macWhatsAppUi(options: { exec?: Exec } = {}): WhatsAppUi {
  const exec = options.exec ?? realExec;
  return {
    installed: async () => WHATSAPP_APP_PATHS.some((p) => existsSync(p)),
    running: () => whatsAppDesktopRunning(exec),
    accessibilityAllowed: async () => z.object({ trusted: z.boolean() }).parse(await jxa(exec, TRUSTED_SCRIPT)).trusted,
    windowFound: async () => z.object({ found: z.boolean() }).parse(await jxa(exec, WINDOW_FOUND_SCRIPT)).found,
    async openChat(phoneDigits, text) {
      const url = whatsappSendUrl(phoneDigits, text);
      try {
        // -b sends the link to WhatsApp desktop itself, never to a browser or another app that claims whatsapp://.
        await exec("open", ["-b", WHATSAPP_BUNDLE_ID, url], { timeout: 10_000, maxBuffer: 100_000 });
      } catch {
        // Node's message repeats the command line, with the number and the text: never pass it on.
        throw new Error("WhatsApp desktop could not open the chat (the open command failed)");
      }
    },
    readScreen: async () => ScreenSchema.parse(await jxa(exec, READ_SCREEN_SCRIPT)),
    pressSend: async (expectedText, header, pressBy) =>
      PressSchema.parse(await jxa(exec, PRESS_SEND_SCRIPT, [expectedText, JSON.stringify(header), String(pressBy)])),
  };
}
