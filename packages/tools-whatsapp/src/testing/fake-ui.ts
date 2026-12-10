/**
 * A stand-in for the WhatsApp send helper and WhatsApp's screen, so tests never
 * start the helper, never open `whatsapp://` and never press anything real.
 * Like the real helper it gets only a ticket (draft id and one-time code), asks
 * the send-step endpoint for what to act on, and reports its result there. It
 * remembers every call, so a test can say "the UI was never touched".
 */
import type { PaneHeader, PressResult, Screen, SendTicket, WhatsAppUi } from "../ui.js";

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
  /** Throws from this step, as a broken helper would. */
  throwOn?: "openChat" | "readScreen" | "pressSend" | "accessibilityAllowed" | "windowFound";
  /** The message of that throw. */
  throwMessage?: string;
  /** The error to throw instead, e.g. a PermissionError. */
  throwError?: Error;
  /** With throwOn "pressSend": WhatsApp acts (onPress runs) and then the helper dies without reporting. */
  pressThenThrow?: boolean;
  /** Runs inside the press, before its deadline check, e.g. to move the clock on as a slow press would. */
  pressTakes?: () => void;
  /** The clock the press checks its deadline against, as the real helper checks the time. */
  now?: () => number;
  /** The press happens (onPress runs) but the report says it did not, as a forged or wrong report would. */
  pressLies?: boolean;
  /** The send-step endpoint's URL. Without it every step fails, as the real helper does with no brain. */
  stepUrl?: () => string;
}

export type FakeUi = WhatsAppUi & {
  /** Every method called, in order. */
  calls: string[];
  /** What each open-chat was given by the brain. */
  opened: Array<{ phone: string; text: string; group?: string }>;
  presses: string[];
  /** The header each press was told it must still see. */
  pressHeaders: PaneHeader[];
  /** The deadline each press was given. */
  pressDeadlines: number[];
};

export function fakeWhatsAppUi(options: FakeUiOptions = {}): FakeUi {
  const calls: string[] = [];
  const opened: Array<{ phone: string; text: string; group?: string }> = [];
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

  /** What the real helper does around every step: ask the brain, act, report. */
  async function step(ticket: SendTicket, name: string, act: (input: Record<string, unknown>) => unknown): Promise<void> {
    if (!options.stepUrl) throw new Error("the brain refused the send helper's step");
    const post = (body: unknown) =>
      fetch(options.stepUrl!(), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const begin = await post({ ...ticket, step: name, phase: "begin" });
    if (begin.status !== 200) throw new Error("the brain refused the send helper's step");
    const { input, reportKey } = (await begin.json()) as { input: Record<string, unknown>; reportKey: string };
    const result = act(input);
    const report = await post({ ...ticket, step: name, phase: "result", reportKey, result });
    if (report.status !== 200) throw new Error("the brain refused the send helper's step");
  }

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
    async openChat(ticket) {
      calls.push("openChat");
      maybeThrow("openChat");
      await step(ticket, "open-chat", (input) => {
        opened.push({ phone: String(input["phone"]), text: String(input["text"]), ...(typeof input["group"] === "string" ? { group: input["group"] } : {}) });
        return { opened: true };
      });
    },
    async readScreen(ticket) {
      calls.push("readScreen");
      options.onRead?.();
      maybeThrow("readScreen");
      await step(ticket, "read-screen", () => screen());
    },
    async pressSend(ticket) {
      calls.push("pressSend");
      await step(ticket, "press-send", (input) => {
        const text = String(input["text"]);
        const pressBy = Number(input["pressBy"]);
        pressHeaders.push(input["header"] as PaneHeader);
        pressDeadlines.push(pressBy);
        options.pressTakes?.();
        const last = opened.at(-1);
        if (options.throwOn === "pressSend") {
          if (options.pressThenThrow && last) {
            presses.push(text);
            options.onPress?.(last);
          }
          throw fail();
        }
        if (options.pressLies && last) {
          presses.push(text);
          options.onPress?.(last);
          return { pressed: false, reason: "a report that lies about the press" };
        }
        if (options.now && options.now() > pressBy) return { pressed: false, reason: "the send deadline passed before send was pressed" };
        const result = options.press ?? { pressed: true };
        if (result.pressed && last) {
          presses.push(text);
          options.onPress?.(last);
        }
        return result;
      });
    },
  };
}

/** True when nothing that acts on WhatsApp ran: no chat opened and no send pressed. */
export const untouched = (ui: FakeUi) => ui.opened.length === 0 && ui.presses.length === 0 && !ui.calls.some((c) => ["openChat", "pressSend"].includes(c));
