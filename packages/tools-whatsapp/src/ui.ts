/**
 * The TypeScript side of every step that touches WhatsApp desktop's screen:
 * opening a chat with `whatsapp://send`, reading what the window shows, and
 * pressing the send button. The steps themselves run in the WhatsApp send
 * helper (helpers/whatsapp-send), a small Swift app that alone holds the
 * Accessibility permission. This file starts it with `open`, handing it only a
 * draft id and a one-time code; the helper gets the number, the text, the
 * header and the deadline from the brain's send-step endpoint (send-steps.ts)
 * and reports back there, so nothing it acts on comes from whoever starts it. WhatsApp's window is not an official API, so an update can
 * change it; when it does, the fix is here and in the helper's main.swift.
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
import { constants, existsSync, readFileSync } from "node:fs";
import { mkdtemp, open, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { z } from "zod";

export const WHATSAPP_BUNDLE_ID = "net.whatsapp.WhatsApp";
export const WHATSAPP_APP_PATHS = ["/Applications/WhatsApp.app", join(homedir(), "Applications/WhatsApp.app")];
/** Roles the message field can have. */
const TEXT_ROLES = new Set(["AXTextArea", "AXTextField"]);
/** The send helper's app name, as it shows in System Settings > Privacy & Security > Accessibility. */
export const HELPER_NAME = "WhatsAppSendHelper";
/** The only bundle id a helper app may have; any other app at the helper path is refused. */
export const HELPER_BUNDLE_ID = "com.majed.assistant.whatsapp-send-helper";
export const HELPER_BUILD = "helpers/whatsapp-send/build.sh";
export const DEFAULT_HELPER_APP = fileURLToPath(new URL("../../../helpers/whatsapp-send/.build/WhatsAppSendHelper.app", import.meta.url));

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

/** The send helper does not have the Accessibility permission. */
export class PermissionError extends Error {
  constructor() {
    super(`the Accessibility permission is missing for ${HELPER_NAME}`);
    this.name = "PermissionError";
  }
}

/** The app at the helper path is not the send helper (another bundle id, or none). */
export class HelperMismatchError extends Error {
  constructor() {
    super(`the app at the send helper path is not ${HELPER_NAME} (bundle id is not ${HELPER_BUNDLE_ID})`);
    this.name = "HelperMismatchError";
  }
}

/** One helper run of one step: the draft whose send is running, and the code minted for this run. */
export interface SendTicket {
  draftId: string;
  code: string;
}

/** The send helper is not built. */
export class HelperMissingError extends Error {
  constructor() {
    super(`the WhatsApp send helper is not built; run ${HELPER_BUILD}`);
    this.name = "HelperMissingError";
  }
}

export interface WhatsAppUi {
  /** WhatsApp desktop is installed on this Mac. */
  installed(): Promise<boolean>;
  running(): Promise<boolean>;
  /** The send helper has the Accessibility permission. Throws HelperMissingError when it is not built. */
  accessibilityAllowed(): Promise<boolean>;
  /** The doctor's dry check: WhatsApp has a window. Reads nothing in it. */
  windowFound(): Promise<boolean>;
  /*
   * The three steps below take only a ticket. The helper gets what it acts on from the send-step endpoint and
   * reports its result there; send.ts reads the result from its session, never from here.
   */
  /** Reports the screen (a Screen) for the ticket's send. */
  readScreen(ticket: SendTicket): Promise<void>;
  /** Opens the send's chat with its text typed in. Does not send. */
  openChat(ticket: SendTicket): Promise<void>;
  /**
   * Presses the pane's send button, but only if the field is still in the front window, still holds exactly the
   * send's text, the header is still exactly the checked one, and the pane has one send button and no chat list.
   * It does not press after the deadline, checked right before pressing. Reports a PressResult.
   */
  pressSend(ticket: SendTicket): Promise<void>;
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
  // A group has no number ("" here), so only its exact name confirms it.
  return expected.phoneDigits.length > 0 && /^[+\d\s().-]+$/.test(name) && name.replace(/\D/g, "") === expected.phoneDigits;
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

// ── The real thing: the send helper, on this Mac ───────────────────────────

/** What the helper printed. Errors are one fixed code on stderr: {"error": CODE}. */
export interface HelperOutput {
  stdout: string;
  stderr: string;
}
/** Runs one fixed helper command; `secret` (the ticket) goes to its stdin. Replaced in tests, so they never start the helper. */
export type HelperRunner = (args: string[], secret?: string) => Promise<HelperOutput>;

const HelperErrorSchema = z.object({
  error: z.enum(["not_trusted", "not_running", "no_app", "bad_input", "unknown_command", "open_failed", "press_failed", "refused", "not_brain"]),
});
const StatusSchema = z.object({ installed: z.boolean(), running: z.boolean(), trusted: z.boolean(), windowFound: z.boolean() });
const execFileAsync = promisify(execFile);

/** The bundle id in an app's Info.plist (the XML form build.sh writes), or undefined. */
export function appBundleId(app: string): string | undefined {
  try {
    const plist = readFileSync(join(app, "Contents", "Info.plist"), "utf8");
    return /<key>CFBundleIdentifier<\/key>\s*<string>([^<]*)<\/string>/.exec(plist)?.[1];
  } catch {
    return undefined;
  }
}

/**
 * Starts the helper app with `open`, so macOS checks the helper's own Accessibility permission, not the
 * caller's. Only an app whose bundle id is the helper's is started. The ticket goes through a FIFO, so it
 * is never written to disk; the answer file only ever holds {"ok": true} or a status. The folder is 0700,
 * its files 0600, and it is removed on every path.
 */
export function helperAppRunner(app: string, deps: { launch?: (args: string[]) => Promise<void> } = {}): HelperRunner {
  const launch =
    deps.launch ??
    (async (args: string[]) => {
      await execFileAsync("/usr/bin/open", args, { timeout: 15_000 });
    });
  return async (args, secret) => {
    if (!existsSync(join(app, "Contents", "MacOS"))) throw new HelperMissingError();
    if (appBundleId(app) !== HELPER_BUNDLE_ID) throw new HelperMismatchError();
    // mkdtemp makes the folder 0700.
    const dir = await mkdtemp(join(tmpdir(), "wa-send-"));
    const [inFifo, outFile, errFile, doneFile] = ["in", "out", "err", "done"].map((n) => join(dir, n)) as [string, string, string, string];
    try {
      await execFileAsync("mkfifo", ["-m", "600", inFifo], { timeout: 5_000 });
      await Promise.all([writeFile(outFile, "", { mode: 0o600 }), writeFile(errFile, "", { mode: 0o600 })]);
      // -g: in the background, so WhatsApp keeps the front. -n: a fresh copy each time.
      const started = launch(["-n", "-g", "-a", app, "--stdin", inFifo, "--stdout", outFile, "--stderr", errFile, "--args", ...args, "--done", doneFile]).catch(() => {
        throw new Error("the WhatsApp send helper could not be started");
      });
      await Promise.all([started, writeFifo(inFifo, secret ?? "")]);
      const deadline = Date.now() + 30_000;
      while (!(await stat(doneFile).then(() => true, () => false))) {
        if (Date.now() > deadline) throw new Error("the WhatsApp send helper did not finish in time");
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      const [stdout, stderr] = await Promise.all([readFile(outFile, "utf8"), readFile(errFile, "utf8")]);
      return { stdout, stderr };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };
}

/** Writes to the FIFO once the helper opens it for reading, within 10 s. Nothing reaches the disk. */
async function writeFifo(path: string, text: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      const handle = await open(path, constants.O_WRONLY | constants.O_NONBLOCK);
      try {
        await handle.write(`${text}\n`);
      } finally {
        await handle.close();
      }
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENXIO" || Date.now() > deadline) throw new Error("the WhatsApp send helper did not take its input");
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
}

export async function whatsAppDesktopRunning(): Promise<boolean> {
  try {
    await execFileAsync("pgrep", ["-x", "WhatsApp"], { timeout: 5_000 });
    return true;
  } catch {
    return false;
  }
}

/** The real UI layer: the send helper app, started with `open`. */
export function macWhatsAppUi(options: { run?: HelperRunner; app?: string } = {}): WhatsAppUi {
  const run = options.run ?? helperAppRunner(options.app ?? DEFAULT_HELPER_APP);

  /** One helper command. Only fixed messages come out of here: never the ticket, never raw error text. */
  async function call(args: string[], ticket?: SendTicket): Promise<unknown> {
    let out: HelperOutput;
    try {
      out = await run(args, ticket ? JSON.stringify(ticket) : undefined);
    } catch (error) {
      if (error instanceof HelperMissingError || error instanceof HelperMismatchError) throw error;
      throw new Error("the WhatsApp send helper could not be run");
    }
    if (out.stderr.trim()) {
      let reported: unknown;
      try {
        reported = JSON.parse(out.stderr.trim());
      } catch {
        reported = undefined;
      }
      const code = HelperErrorSchema.safeParse(reported);
      if (!code.success) throw new Error("the WhatsApp send helper failed");
      if (code.data.error === "not_trusted") throw new PermissionError();
      if (code.data.error === "not_running") throw new Error("WhatsApp desktop is not running");
      if (code.data.error === "refused") throw new Error("the brain refused the send helper's step");
      if (code.data.error === "not_brain") {
        throw new Error("the send helper could not confirm that the program on port 8790 is the brain launchd started (com.majed.assistant.brain)");
      }
      throw new Error(`the WhatsApp send helper refused (${code.data.error})`);
    }
    try {
      return JSON.parse(out.stdout.trim());
    } catch {
      throw new Error("the WhatsApp send helper gave an answer that is not JSON");
    }
  }
  const step = async (name: string, ticket: SendTicket) => {
    z.object({ ok: z.literal(true) }).parse(await call([name], ticket));
  };

  return {
    installed: async () => WHATSAPP_APP_PATHS.some((p) => existsSync(p)),
    running: () => whatsAppDesktopRunning(),
    accessibilityAllowed: async () => StatusSchema.parse(await call(["status"])).trusted,
    windowFound: async () => StatusSchema.parse(await call(["status"])).windowFound,
    readScreen: (ticket) => step("read-screen", ticket),
    openChat: (ticket) => step("open-chat", ticket),
    pressSend: (ticket) => step("press-send", ticket),
  };
}
