/**
 * Runs one approved `whatsapp_draft_send` draft, once. Only the gateway calls
 * this, from `execute`, after Majed approved the draft; the recipient and text
 * come from the stored, approved payload and nothing else.
 *
 * Steps, each stopping with what happened when it goes wrong:
 *   1. sending is turned on, and the approval: a grant the gateway minted, by
 *      Majed, for this exact payload, just now, for a draft made recently
 *   2. claim the draft id on disk, so it can never send twice
 *   3. Accessibility permission, WhatsApp running, the chat known to WhatsApp
 *      under the name on the card, and nothing already typed in the field
 *   4. open the chat with the text typed in, and wait for the screen to show it
 *   5. press send, only if the open chat and the text are the approved ones
 *   6. confirm a new outgoing row with the exact text in WhatsApp's database
 * Nothing is ever retried, and there is no other way of sending to fall back to.
 * Once send may have been pressed, a failure never says "nothing was sent".
 */
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hashPayload, isApprovalGrant, type ExecuteContext, type Logger } from "@assistant/mcp-server";
import { z } from "zod";
import type { OutgoingMessage, WhatsAppReader } from "./reader.js";
import { SEND_STEP_PORT, type SendSteps, type StepName } from "./send-steps.js";
import {
  checkScreen,
  fieldHasText,
  HELPER_NAME,
  HelperMismatchError,
  HelperMissingError,
  normalName,
  PermissionError,
  PressSchema,
  sameText,
  ScreenSchema,
  type PressResult,
  type WhatsAppUi,
} from "./ui.js";

export const SEND_TEXT_MAX = 2_000;
/** A person's chat, stored under their phone number. Groups and privacy ids (@lid) have no `whatsapp://send` link. */
export const PERSON_JID = /^(\d{6,15})@s\.whatsapp\.net$/;
/** A group chat. It has no `whatsapp://send` link, so it is opened through WhatsApp's search by its exact name. */
export const GROUP_JID = /^\d{6,30}(?:-\d{6,15})?@g\.us$/;

export const SendPayloadSchema = z.object({
  chatJid: z
    .string()
    .refine((j) => PERSON_JID.test(j) || GROUP_JID.test(j), "only a person's chat stored under a phone number, or a group, can be sent to"),
  chatName: z.string().min(1).max(200),
  text: z
    .string()
    .min(1)
    .max(SEND_TEXT_MAX)
    .refine((t) => t === t.trim() && !t.includes("\r"), "the text must not start or end with spaces, or hold \\r"),
  /** When the draft was made, by this package's clock. The model cannot set it. */
  draftedAt: z.iso.datetime(),
});
export type SendPayload = z.infer<typeof SendPayloadSchema>;

/** What a confirmed send returns. It says which row confirmed it, never the text. */
export const SendResultSchema = z.object({
  sent: z.literal(true),
  chat: z.string(),
  messageId: z.number().int(),
  confirmedAt: z.string(),
});
export type SendResult = z.infer<typeof SendResultSchema>;

export interface SendTiming {
  /** How long to wait for the chat and the text to show after opening it. */
  screenWaitMs: number;
  /** How long to wait for the outgoing row in the database after pressing send. */
  confirmWaitMs: number;
  pollMs: number;
  /** An approval older than this is refused: approving and sending happen together. */
  grantMaxAgeMs: number;
  /** Send must be pressed within this long after approval, or the send stops without pressing. */
  pressWithinMs: number;
}
export const DEFAULT_TIMING: SendTiming = { screenWaitMs: 8_000, confirmWaitMs: 10_000, pollMs: 500, grantMaxAgeMs: 60_000, pressWithinMs: 30_000 };
export const DEFAULT_MAX_DRAFT_AGE_MIN = 15;
/** The database's clock and this one can differ a little. */
const CLOCK_SLACK_MS = 5_000;

export interface SendDeps {
  ui: WhatsAppUi | undefined;
  /** The endpoint the helper asks for each step's input. Without it nothing is sent. */
  steps: SendSteps | undefined;
  /** WHATSAPP_SEND_ENABLED=on, read at the moment of sending. */
  enabled: () => boolean;
  /** WHATSAPP_SEND_GROUPS=on, read at the moment of sending. Off by default: group sends open the chat through search. */
  groupsEnabled?: () => boolean;
  /** A draft older than this when approved is refused. */
  maxDraftAgeMs: number;
  openReader: () => WhatsAppReader;
  dataDir: string;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  log: Logger;
  timing?: Partial<SendTiming>;
}

/** A send that stopped. The message says exactly where, and whether send may have been pressed. */
export class SendError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SendError";
  }
}

// ── One use per draft ───────────────────────────────────────────────────────

/** What the ledger keeps per draft: ids and outcomes only, never the text or the chat. */
const LedgerEntrySchema = z.object({
  draftId: z.string(),
  payloadHash: z.string(),
  claimedAt: z.string(),
  /** The brain process that claimed it, so a restart can tell a dead send from one still running. */
  pid: z.number().int().positive().optional(),
  /** "interrupted": the brain stopped mid-send; found and reported at the next start. */
  outcome: z.enum(["claimed", "sent", "stopped", "unconfirmed", "interrupted"]).default("claimed"),
  finishedAt: z.string().optional(),
  messageId: z.number().optional(),
});
type LedgerEntry = z.infer<typeof LedgerEntrySchema>;

export const LEDGER_DIR = "whatsapp-sends";
const ledgerFile = (dataDir: string, draftId: string) => join(dataDir, LEDGER_DIR, `${draftId.replace(/[^a-zA-Z0-9-]/g, "_")}.json`);

/** Claims a draft for its one send. False when it was claimed before, by this run or any earlier one. */
export function claimDraft(dataDir: string, entry: Omit<LedgerEntry, "outcome">): boolean {
  mkdirSync(join(dataDir, LEDGER_DIR), { recursive: true, mode: 0o700 });
  try {
    // "wx": the file is created only if it does not exist yet, in one step.
    writeFileSync(ledgerFile(dataDir, entry.draftId), JSON.stringify({ ...entry, outcome: "claimed" }), { flag: "wx", mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

function finishDraft(dataDir: string, draftId: string, patch: Pick<LedgerEntry, "outcome"> & { messageId?: number }, at: string): void {
  const file = ledgerFile(dataDir, draftId);
  const entry = LedgerEntrySchema.parse(JSON.parse(readFileSync(file, "utf8")));
  writeFileSync(file, JSON.stringify({ ...entry, ...patch, finishedAt: at }), { mode: 0o600 });
}

export function readLedger(dataDir: string, draftId: string): LedgerEntry | undefined {
  try {
    return LedgerEntrySchema.parse(JSON.parse(readFileSync(ledgerFile(dataDir, draftId), "utf8")));
  } catch {
    return undefined;
  }
}

/** A claim younger than this may belong to a send still running in another brain process. */
export const RECENT_CLAIM_MS = 2 * 60_000;

/** True while a process with this id exists. */
function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export const INTERRUPTED_MESSAGE =
  "The brain stopped in the middle of this send. It may or may not have gone out: check the chat in WhatsApp before asking again. It was not retried.";

/**
 * At start-up: sends claimed but never finished, because the brain died mid-send. Each is marked
 * "interrupted" in the ledger, so it is reported once, and returned for the gateway to mark failed.
 * It reads ids only and never touches WhatsApp.
 */
export function reportInterrupted(dataDir: string, now: () => Date): Array<{ draftId: string; error: string }> {
  let files: string[];
  try {
    files = readdirSync(join(dataDir, LEDGER_DIR)).filter((f) => f.endsWith(".json"));
  } catch {
    return [];
  }
  const found: Array<{ draftId: string; error: string }> = [];
  for (const file of files) {
    const path = join(dataDir, LEDGER_DIR, file);
    let entry: LedgerEntry;
    try {
      entry = LedgerEntrySchema.parse(JSON.parse(readFileSync(path, "utf8")));
    } catch {
      continue;
    }
    if (entry.outcome !== "claimed" || ledgerFile(dataDir, entry.draftId) !== path) continue;
    // A claim whose brain process is gone was interrupted, however young. Otherwise, claimed in the last
    // 2 minutes: another brain (the launchd one) may be sending it right now, so it waits for a later start.
    const claimantGone = entry.pid !== undefined && entry.pid !== process.pid && !processAlive(entry.pid);
    if (!claimantGone && !(now().getTime() - Date.parse(entry.claimedAt) >= RECENT_CLAIM_MS)) continue;
    writeFileSync(path, JSON.stringify({ ...entry, outcome: "interrupted", finishedAt: now().toISOString() }), { mode: 0o600 });
    found.push({ draftId: entry.draftId, error: INTERRUPTED_MESSAGE });
  }
  return found;
}

// ── The send ────────────────────────────────────────────────────────────────

const NOT_SENT = "Nothing was sent.";
const MAYBE_SENT = "It may or may not have gone out: check the chat in WhatsApp before asking again. It was not retried.";

/** When a send draft stops being approvable, for the card. */
export function draftExpiry(draftedAt: string, maxDraftAgeMs: number): string {
  const at = new Date(Date.parse(draftedAt) + maxDraftAgeMs);
  const when = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Istanbul", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(at);
  return `Approve by ${when} (Istanbul time); after that it is refused and you ask again`;
}

/**
 * Other chats a search for this group's name would also show: any chat whose name contains it, apart from the
 * group itself. A group is only sent to when this is empty, so the search can only open the right one.
 */
export function groupLookalikes(reader: WhatsAppReader, groupJid: string, groupName: string): string[] {
  return reader
    .findChats(groupName.trim(), 10_000)
    .filter((c) => c.jid !== groupJid)
    .map((c) => c.name)
    .slice(0, 5);
}

export async function sendApprovedDraft(deps: SendDeps, rawPayload: unknown, ctx: ExecuteContext): Promise<SendResult> {
  const timing = { ...DEFAULT_TIMING, ...deps.timing };
  const now = () => deps.now().getTime();

  // 1. Turned on, and the approval. Checked again here, so nothing but Majed's approval from the gateway reaches the screen.
  if (!deps.enabled()) throw new SendError(`Refused: WhatsApp sending is turned off (WHATSAPP_SEND_ENABLED is not "on"). ${NOT_SENT}`);
  const grant = ctx.approval;
  if (!isApprovalGrant(grant)) throw new SendError(`Refused: this send has no approval from Majed. ${NOT_SENT}`);
  if (ctx.caller.role !== "owner" || grant.approvedBy !== ctx.caller.userId) {
    throw new SendError(`Refused: only Majed can approve a WhatsApp send. ${NOT_SENT}`);
  }
  const parsed = SendPayloadSchema.safeParse(rawPayload);
  if (!parsed.success) throw new SendError(`Refused: the approved draft is not a valid WhatsApp send. ${NOT_SENT}`);
  const payload = parsed.data;
  if (hashPayload(rawPayload) !== grant.payloadHash) {
    throw new SendError(`Refused: the draft is not the one Majed approved. ${NOT_SENT}`);
  }
  const approvedAt = Date.parse(grant.approvedAt);
  const age = now() - approvedAt;
  if (!(age >= -CLOCK_SLACK_MS && age <= timing.grantMaxAgeMs)) {
    throw new SendError(`Refused: the approval has expired. Draft it again and approve the new draft. ${NOT_SENT}`);
  }
  // An edit can change draftedAt: one later than the approval would slip past the age limit.
  if (Date.parse(payload.draftedAt) > approvedAt + CLOCK_SLACK_MS) {
    throw new SendError(`Refused: the draft's time is later than its approval, so its age cannot be trusted. Ask again for a fresh draft. ${NOT_SENT}`);
  }
  if (approvedAt - Date.parse(payload.draftedAt) > deps.maxDraftAgeMs) {
    const minutes = Math.round(deps.maxDraftAgeMs / 60_000);
    throw new SendError(`Refused: this draft was more than ${minutes} minutes old when it was approved. Ask again for a fresh draft. ${NOT_SENT}`);
  }

  const isGroup = GROUP_JID.test(payload.chatJid);
  if (isGroup && !(deps.groupsEnabled?.() ?? false)) {
    throw new SendError(`Refused: sending to WhatsApp groups is turned off (WHATSAPP_SEND_GROUPS is not "on"). ${NOT_SENT}`);
  }

  // 2. One send per draft, ever: claimed on disk before anything touches WhatsApp.
  const claimed = claimDraft(deps.dataDir, { draftId: grant.draftId, payloadHash: grant.payloadHash, claimedAt: deps.now().toISOString(), pid: process.pid });
  if (!claimed) throw new SendError(`Refused: this draft was already used for a send. Nothing was sent again.`);

  const phoneDigits = PERSON_JID.exec(payload.chatJid)?.[1] ?? "";
  /** Error text from outside (the UI layer, the OS) can repeat the number or the text: both are cut out. */
  const scrub = (message: string) =>
    [payload.text, encodeURIComponent(payload.text), phoneDigits]
      .filter((s) => s.length > 0)
      .reduce((m, s) => m.split(s).join("…"), message)
      .replace(/whatsapp:\/\/\S*/g, "whatsapp://…")
      .slice(0, 300);
  const finish = (outcome: LedgerEntry["outcome"], messageId?: number) => {
    try {
      finishDraft(deps.dataDir, grant.draftId, { outcome, ...(messageId === undefined ? {} : { messageId }) }, deps.now().toISOString());
    } catch {
      // The claim already stops a second send; the outcome is only a note.
    }
  };

  let opened = false;
  let mayHavePressed = false;
  const leftover = () =>
    opened ? " The approved text may still be typed in WhatsApp's message field; clear it there before asking again." : "";
  const stop = (reason: string): never => {
    finish("stopped");
    deps.log.warn("whatsapp send stopped before pressing send", { draftId: grant.draftId });
    throw new SendError(`Stopped before sending: ${scrub(reason)}. ${NOT_SENT}${leftover()} It was not retried.`);
  };
  const describe = (error: unknown) =>
    error instanceof PermissionError
      ? `the Accessibility permission is missing for the WhatsApp send helper (${HELPER_NAME}); allow it in System Settings > Privacy & Security > Accessibility`
      : error instanceof HelperMissingError || error instanceof HelperMismatchError
        ? error.message
        : scrub(error instanceof Error ? error.message : String(error));

  const ui = deps.ui;
  if (!ui) return stop("sending is not set up in this copy of the assistant (it has no WhatsApp UI layer)");
  if (!deps.steps || !(await deps.steps.listen())) {
    return stop(`the brain could not hold its send-step port (${SEND_STEP_PORT} on 127.0.0.1); another program may be using it`);
  }
  // From here the helper can get this send's number and text, but only with a code minted below, step by step.
  const pressBy = approvedAt + timing.pressWithinMs;
  const session = deps.steps.open(grant.draftId, {
    phone: PERSON_JID.exec(payload.chatJid)?.[1] ?? "",
    text: payload.text,
    pressBy,
    ...(isGroup ? { group: payload.chatName } : {}),
  });
  const ticket = (step: StepName) => ({ draftId: grant.draftId, code: session.issue(step) });
  /** One helper run of one step; its result comes from the session, as the helper reported it to the brain. */
  const runStep = async (step: StepName, call: (t: { draftId: string; code: string }) => Promise<void>): Promise<unknown> => {
    const t = ticket(step);
    await call(t);
    const result = session.take(t.code);
    if (result === undefined) throw new Error("the WhatsApp send helper gave no answer");
    return result;
  };
  const readScreen = async () => ScreenSchema.parse(await runStep("read-screen", (t) => ui.readScreen(t)));

  try {
    // 3. What the send needs.
    if (ctx.signal.aborted) return stop("the send was cancelled");
    if (!(await ui.accessibilityAllowed())) throw new PermissionError();
    if (!(await ui.running())) return stop("WhatsApp desktop is not running; open it and draft the message again");
    const before = withReader(deps, (reader) => ({
      chat: reader.chatByJid(payload.chatJid),
      lastId: reader.maxMessageId(),
      // A group is found by typing its name into WhatsApp's search: no other chat may show up for that name.
      lookalikes: isGroup ? groupLookalikes(reader, payload.chatJid, payload.chatName) : [],
    }));
    if (!before.chat) return stop(`WhatsApp has no chat with ${payload.chatName}`);
    if (before.chat.isGroup !== isGroup) return stop(isGroup ? "that chat is not a group" : "that chat is a group, and the draft was for a person");
    if (before.lookalikes.length > 0) {
      return stop(`another chat has the same or a similar name (${before.lookalikes.join(", ")}), so searching for the group could open the wrong one`);
    }
    // An edit can pair any name with any number: the screen is checked against WhatsApp's own name for the number.
    if (normalName(before.chat.name) !== normalName(payload.chatName)) {
      return stop(`the name on the card (${payload.chatName}) does not match WhatsApp's name for that number (${before.chat.name})`);
    }
    // Never type over, or send, what is already in the field.
    if (fieldHasText(await readScreen())) {
      return stop("WhatsApp's message field already has text in it, so nothing was typed over it; send or clear it in WhatsApp first");
    }
    const expected = { chatName: before.chat.name, phoneDigits, text: payload.text };
    const startedAt = now();

    // 4. Open the chat with the text typed in, and wait until the screen shows exactly that.
    opened = true;
    await runStep("open-chat", (t) => ui.openChat(t));
    const screenUntil = now() + timing.screenWaitMs;
    let verdict: ReturnType<typeof checkScreen> = { ok: false, reason: "the screen was not read" };
    for (;;) {
      verdict = checkScreen(await readScreen(), expected);
      if (verdict.ok || now() >= screenUntil) break;
      await deps.sleep(timing.pollMs);
    }
    if (!verdict.ok) return stop(verdict.reason);
    if (ctx.signal.aborted) return stop("the send was cancelled before send was pressed");
    if (now() > pressBy) {
      return stop(`it took too long to get WhatsApp ready (more than ${Math.round(timing.pressWithinMs / 1000)} s after approval)`);
    }

    // 5. Press send. The UI layer checks the field, the header and the deadline once more right before it presses.
    mayHavePressed = true;
    let press: PressResult | undefined;
    let pressError: unknown;
    session.setHeader(verdict.header);
    try {
      press = PressSchema.parse(await runStep("press-send", (t) => ui.pressSend(t)));
    } catch (error) {
      // It may have pressed before failing (a timeout, a killed helper, no report): only the database can tell.
      pressError = error;
    }
    // 6. Confirm: a new outgoing row in this chat, after the send started, with exactly the approved text.
    // Always, once press-send has begun: a report alone never decides that nothing went out.
    const confirmed = await confirm(deps, timing, payload, before.lastId, startedAt);
    if (confirmed.match) {
      finish("sent", confirmed.match.id);
      deps.log.info("whatsapp send confirmed", { draftId: grant.draftId, messageId: confirmed.match.id });
      return { sent: true, chat: before.chat.name, messageId: confirmed.match.id, confirmedAt: deps.now().toISOString() };
    }
    // "Nothing was sent" only when the helper's own report (it carried the begin answer's key) says it did not
    // press, and the database shows no new message either.
    if (press && !press.pressed && pressError === undefined && !confirmed.readError) {
      mayHavePressed = false;
      return stop(press.reason ?? "send could not be pressed");
    }
    finish("unconfirmed");
    deps.log.warn("whatsapp send may have been pressed but is not confirmed", { draftId: grant.draftId });
    const within = `within ${Math.round(timing.confirmWaitMs / 1000)} s`;
    const missing = confirmed.readError ? `WhatsApp's database could not be read to confirm it ${within}` : `no matching outgoing message appeared in WhatsApp's database ${within}`;
    throw new SendError(
      pressError === undefined
        ? `${press?.pressed ? "Send was pressed" : "The helper said send was not pressed"}, but ${missing}. ${MAYBE_SENT}`
        : `Pressing send failed partway (${describe(pressError)}), and ${missing}. ${MAYBE_SENT}`,
    );
  } catch (error) {
    if (error instanceof SendError) throw error;
    finish(mayHavePressed ? "unconfirmed" : "stopped");
    throw new SendError(
      mayHavePressed
        ? `Send may have been pressed, then something failed: ${describe(error)}. ${MAYBE_SENT}`
        : `Stopped before sending: ${describe(error)}. ${NOT_SENT}${leftover()} It was not retried.`,
    );
  } finally {
    // The send is over: its codes stop working at once.
    session.end();
  }
}

async function confirm(
  deps: SendDeps,
  timing: SendTiming,
  payload: SendPayload,
  afterId: number,
  startedAt: number,
): Promise<{ match?: OutgoingMessage; readError: boolean }> {
  const until = deps.now().getTime() + timing.confirmWaitMs;
  let readError = false;
  for (;;) {
    try {
      const rows = withReader(deps, (reader) => reader.outgoingAfter(payload.chatJid, afterId));
      const match = rows.find(
        (r) => r.text !== null && sameText(r.text, payload.text) && r.sentAt !== null && Date.parse(r.sentAt) >= startedAt - CLOCK_SLACK_MS,
      );
      if (match) return { match, readError: false };
      readError = false;
    } catch {
      readError = true;
    }
    if (deps.now().getTime() >= until) return { readError };
    await deps.sleep(timing.pollMs);
  }
}

function withReader<T>(deps: SendDeps, fn: (reader: WhatsAppReader) => T): T {
  const reader = deps.openReader();
  try {
    return fn(reader);
  } finally {
    reader.close();
  }
}
