/**
 * A stand-in for WhatsApp desktop's screen (ui.ts), so tests never open
 * `whatsapp://`, never run osascript and never press anything real. It
 * remembers every call, so a test can say "the UI was never touched".
 */
import type { PaneHeader, PressResult, Screen, WhatsAppUi } from "../ui.js";

export interface FakeUiOptions {
  installed?: boolean;
  running?: boolean;
  accessibility?: boolean;
  windowFound?: boolean;
  /** The chat name in the conversation pane once a chat is opened. */
  title?: string;
  /** What the screen shows before any chat was opened. */
  before?: Partial<Screen>;
  /** Changes what the screen shows after a chat was opened with `opened`. */
  screen?: (opened: { phone: string; text: string } | undefined) => Partial<Screen>;
  /** Runs on every screen read, e.g. to move the clock on as a slow read would. */
  onRead?: () => void;
  press?: PressResult;
  /** Runs when send is pressed, e.g. to write the outgoing row into the fixture database. */
  onPress?: (opened: { phone: string; text: string }) => void;
  /** Throws from this step, as a broken osascript would. */
  throwOn?: "openChat" | "readScreen" | "pressSend" | "accessibilityAllowed" | "windowFound";
  /** The message of that throw. */
  throwMessage?: string;
  /** The error to throw instead, e.g. a PermissionError. */
  throwError?: Error;
  /** With throwOn "pressSend": WhatsApp acts (onPress runs) and then the call throws, like an AppleEvent timeout. */
  pressThenThrow?: boolean;
  /** Runs inside the press, before its deadline check, e.g. to move the clock on as a slow press would. */
  pressTakes?: () => void;
  /** The clock the press checks its deadline against, as the real script checks Date.now(). */
  now?: () => number;
}

export type FakeUi = WhatsAppUi & {
  /** Every method called, in order. */
  calls: string[];
  opened: Array<{ phone: string; text: string }>;
  presses: string[];
  /** The header each press was told it must still see. */
  pressHeaders: PaneHeader[];
  /** The deadline each press was given. */
  pressDeadlines: number[];
};

export function fakeWhatsAppUi(options: FakeUiOptions = {}): FakeUi {
  const calls: string[] = [];
  const opened: Array<{ phone: string; text: string }> = [];
  const presses: string[] = [];
  const pressHeaders: PaneHeader[] = [];
  const pressDeadlines: number[] = [];
  const fail = () => options.throwError ?? new Error(options.throwMessage ?? `fake ${options.throwOn} broke`);
  const maybeThrow = (step: FakeUiOptions["throwOn"]) => {
    if (options.throwOn === step) throw fail();
  };
  const screen = (): Screen => {
    const last = opened.at(-1);
    const common = { running: options.running ?? true, windowFound: options.windowFound ?? true, windowTitle: "WhatsApp", fieldInWindow: true, paneHasChatList: false };
    if (!last) return { ...common, focusedRole: null, focusedValue: null, paneHeadings: [], paneSendButtons: 0, ...options.before };
    return {
      ...common,
      focusedRole: "AXTextArea",
      focusedValue: last.text,
      paneHeadings: [options.title ?? "Parsa"],
      paneSendButtons: 1,
      ...options.screen?.(last),
    };
  };
  return {
    calls,
    opened,
    presses,
    pressHeaders,
    pressDeadlines,
    installed: async () => (calls.push("installed"), options.installed ?? true),
    running: async () => (calls.push("running"), options.running ?? true),
    accessibilityAllowed: async () => (calls.push("accessibilityAllowed"), maybeThrow("accessibilityAllowed"), options.accessibility ?? true),
    windowFound: async () => (calls.push("windowFound"), maybeThrow("windowFound"), options.windowFound ?? true),
    async openChat(phone, text) {
      calls.push("openChat");
      maybeThrow("openChat");
      opened.push({ phone, text });
    },
    async readScreen() {
      calls.push("readScreen");
      options.onRead?.();
      maybeThrow("readScreen");
      return screen();
    },
    async pressSend(expectedText, header, pressBy) {
      calls.push("pressSend");
      pressHeaders.push(header);
      pressDeadlines.push(pressBy);
      options.pressTakes?.();
      if (options.now && options.now() > pressBy) return { pressed: false, reason: "the send deadline passed before send was pressed" };
      const last = opened.at(-1);
      if (options.throwOn === "pressSend") {
        if (options.pressThenThrow && last) {
          presses.push(expectedText);
          options.onPress?.(last);
        }
        throw fail();
      }
      const result = options.press ?? { pressed: true };
      if (result.pressed && last) {
        presses.push(expectedText);
        options.onPress?.(last);
      }
      return result;
    },
  };
}

/** True when nothing that acts on WhatsApp ran: no chat opened and no send pressed. */
export const untouched = (ui: FakeUi) => ui.opened.length === 0 && ui.presses.length === 0 && !ui.calls.some((c) => ["openChat", "pressSend"].includes(c));
