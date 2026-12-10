import { existsSync } from "node:fs";
import { basename, dirname } from "node:path";
import {
  defineDraftTool,
  defineReadTool,
  sinceBeforeUntil,
  TimeWindowShape,
  WINDOW_ORDER,
  type DoctorCheck,
  type DoctorResult,
  type HostServices,
  type ToolPackage,
  type ToolPackageFactory,
} from "@assistant/mcp-server";
import { z } from "zod";
import { DRAFT_TEXT_MAX, openInWhatsAppUrl } from "./draft.js";
import { loadPriorityList, PRIORITY_FILE, type PriorityList } from "./priority.js";
import { kaguosPushSender, type PushSender } from "./push.js";
import { DEFAULT_DB_PATH, openWhatsAppReader, type Chat, type WhatsAppReader } from "./reader.js";
import {
  DEFAULT_MAX_DRAFT_AGE_MIN,
  draftExpiry,
  reportInterrupted,
  GROUP_JID,
  groupLookalikes,
  PERSON_JID,
  SEND_TEXT_MAX,
  SendPayloadSchema,
  SendResultSchema,
  sendApprovedDraft,
  type SendTiming,
} from "./send.js";
import { BRAIN_API_PORT, BRAIN_PROCESS_ENV, findPortOwner } from "./port-owner.js";
import { createSendSteps, SEND_STEP_PORT, type PortOwner, type SendSteps } from "./send-steps.js";
import { HELPER_BUILD, HELPER_NAME, HelperMismatchError, HelperMissingError, macWhatsAppUi, whatsAppDesktopRunning, type WhatsAppUi } from "./ui.js";
import { createWatcher, DEFAULT_INTERVAL_MS, fileCursorStore, type Watcher } from "./watcher.js";

export interface WhatsAppOptions {
  openReader?: () => WhatsAppReader;
  isAppRunning?: () => Promise<boolean>;
  push?: PushSender | undefined;
  /** Start the all-chats watcher. The real package starts it when push is configured. */
  startWatcher?: boolean;
  intervalMs?: number;
  /**
   * The screen steps for an approved send (ui.ts). Without one, an approved `whatsapp_draft_send` stops
   * without sending. Only the brain's real package passes the real one; tests pass a fake.
   */
  ui?: WhatsAppUi | undefined;
  /** Where the helper asks for each step's input (send-steps.ts). Without it an approved send stops without sending. */
  steps?: SendSteps | undefined;
  /** Who holds the helper's port when this package does not (the doctor's port line). */
  sendPortOwner?: () => Promise<PortOwner | undefined>;
  /** For tests: how long a send waits, and how it waits. */
  sendTiming?: Partial<SendTiming>;
  sleep?: (ms: number) => Promise<void>;
}

const ChatSchema = z.object({
  jid: z.string(),
  name: z.string(),
  isGroup: z.boolean(),
  unreadCount: z.number(),
  lastMessageAt: z.string().nullable(),
});
const MessageSchema = z.object({
  id: z.number(),
  sentAt: z.string().nullable(),
  fromMe: z.boolean(),
  text: z.string().nullable(),
  sender: z.string(),
});
const MAX_TEXT = 2_000;
const clip = <T extends { text: string | null }>(m: T): T => ({ ...m, text: m.text && m.text.length > MAX_TEXT ? `${m.text.slice(0, MAX_TEXT)}…` : m.text });

const warn = (detail: string, fix: string): DoctorResult => ({ status: "skip", detail: `WARNING: ${detail}`.slice(0, 300), fix: fix.slice(0, 300) });

type Resolved = { chat: Chat } | { chat: undefined; candidates: Chat[] };
function resolveChat(reader: WhatsAppReader, term: string): Resolved {
  const found = reader.findChats(term.trim());
  const exact = found.find((c) => c.jid === term.trim());
  if (exact) return { chat: exact };
  if (found.length === 1 && found[0]) return { chat: found[0] };
  return { chat: undefined, candidates: found };
}

/** Names compared without case or accents ("görkem" is "Görkem"), and with the Turkish dotless i as i. */
const fold = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").replace(/ı/g, "i").replace(/\s+/g, " ").trim().toLowerCase();

const SEND_MATCH_LIMIT = 10_000;

/**
 * For a send: the chat id itself, or the one chat whose whole name is `term`. A name that is only part of
 * a chat's name ("Ali" for "Alican Yilmaz") is never picked: the candidates go back so Majed chooses.
 */
function resolveExactChat(reader: WhatsAppReader, term: string): Resolved {
  const t = term.trim();
  // Every chat containing the name, not just the newest few: a second chat with exactly this name must be seen.
  const all = reader.findChats(t, SEND_MATCH_LIMIT);
  const found = all.slice(0, 6);
  const byJid = all.find((c) => c.jid === t);
  if (byJid) return { chat: byJid };
  const exact = all.filter((c) => fold(c.name) === fold(t));
  if (exact.length === 1 && exact[0]) return { chat: exact[0] };
  return { chat: undefined, candidates: exact.length > 1 ? exact : found };
}

/** Sending is on only when the setting is exactly "on". */
const SendEnabledSchema = z.literal("on");
const MaxDraftAgeSchema = z.coerce.number().int().min(1).max(1440);

export function createWhatsAppPackage(host: HostServices, options: WhatsAppOptions = {}): ToolPackage {
  const dbPath = host.env("WHATSAPP_DB_PATH") ?? DEFAULT_DB_PATH;
  const openReader = options.openReader ?? (() => openWhatsAppReader(dbPath));
  const isAppRunning = options.isAppRunning ?? whatsAppDesktopRunning;
  const priority = (): PriorityList => loadPriorityList(host.dataDir);

  /** A fresh read-only handle per call, so a WhatsApp update or restart never leaves a stale one. */
  async function withReader<T>(fn: (reader: WhatsAppReader) => T): Promise<T> {
    const reader = openReader();
    try {
      return fn(reader);
    } finally {
      reader.close();
    }
  }

  // Everything below reads other people's messages: private, and untrusted text.
  const shared = { audience: "owner", privacy: "private", untrusted: true, egress: false } as const;

  const unread = defineReadTool({
    ...shared,
    name: "whatsapp_unread",
    description:
      "Lists WhatsApp chats with unread messages, priority contacts first, with how many unread messages each has. " +
      "With `since` (and `until`) it counts only unread messages sent inside that window, so old unread messages are left out. " +
      "The answer repeats the window it used; say it to Majed. Use whatsapp_chat to read the messages.",
    input: z.object({ ...TimeWindowShape, limit: z.number().int().min(1).max(50).default(20) }).refine(sinceBeforeUntil, WINDOW_ORDER),
    output: z.object({
      /** The window used, null for "all unread", so the answer can say what "nothing" covers. */
      since: z.string().nullable(),
      until: z.string().nullable(),
      chats: z.array(ChatSchema.extend({ priority: z.boolean() })),
    }),
    run: async ({ since, until, limit }) =>
      withReader((reader) => {
        const list = priority();
        const chats = reader.unreadChats(limit, since || until ? { since, until } : undefined).map((chat) => ({
          ...chat,
          priority: !chat.isGroup && list.match(chat.jid.split("@")[0] ?? null) !== undefined,
        }));
        return {
          since: since ?? null,
          until: until ?? null,
          chats: [...chats.filter((c) => c.priority), ...chats.filter((c) => !c.priority)],
        };
      }),
  });

  const chat = defineReadTool({
    ...shared,
    name: "whatsapp_chat",
    description:
      "Reads the most recent messages in one WhatsApp chat or group, oldest first. `chat` is a name or a chat id from another WhatsApp tool. " +
      "Pass `since` and `until` to read only one stretch of time. Use it for context before replying.",
    input: z.object({ chat: z.string().min(1).max(200), ...TimeWindowShape, limit: z.number().int().min(1).max(100).default(30) })
      .refine(sinceBeforeUntil, WINDOW_ORDER),
    output: z.object({
      chat: ChatSchema.nullable(),
      candidates: z.array(ChatSchema),
      messages: z.array(MessageSchema),
    }),
    run: async ({ chat: term, since, until, limit }) =>
      withReader((reader) => {
        const resolved = resolveChat(reader, term);
        if (!resolved.chat) return { chat: null, candidates: resolved.candidates, messages: [] };
        const messages = reader.chatMessages(resolved.chat.jid, limit, { since, until }).reverse().map(clip);
        return { chat: resolved.chat, candidates: [], messages };
      }),
  });

  const search = defineReadTool({
    ...shared,
    name: "whatsapp_search",
    description:
      "Finds WhatsApp messages by words, person or date range, newest first. Use for questions like 'what address did Parsa send last week?'. Dates are ISO timestamps.",
    input: z
      .object({
        text: z.string().min(1).max(200).optional(),
        person: z.string().min(1).max(100).optional(),
        ...TimeWindowShape,
        limit: z.number().int().min(1).max(50).default(20),
      })
      .refine((i) => i.text || i.person || i.since || i.until, { message: "give at least one of text, person, since, until" })
      .refine(sinceBeforeUntil, WINDOW_ORDER),
    output: z.object({ messages: z.array(MessageSchema.extend({ chatJid: z.string(), chatName: z.string() })) }),
    run: async (input) => withReader((reader) => ({ messages: reader.search(input).map(clip) })),
  });

  const draft = defineDraftTool({
    audience: "owner",
    privacy: "private",
    changesExisting: true,
    name: "whatsapp_draft",
    description:
      "Drafts a WhatsApp reply in Majed's voice. Nothing is sent: Majed sees the text with an Open in WhatsApp button that pre-fills the chat, and presses send himself. `chat` is a name or chat id.",
    input: z.object({ chat: z.string().min(1).max(200), text: z.string().min(1).max(DRAFT_TEXT_MAX) }),
    payload: z.object({
      chatJid: z.string().min(1),
      chatName: z.string().min(1),
      text: z.string().min(1).max(DRAFT_TEXT_MAX),
    }),
    result: z.object({ url: z.string(), prefilled: z.boolean() }),
    prepare: async ({ chat: term, text }) =>
      withReader((reader) => {
        const resolved = resolveChat(reader, term);
        if (!resolved.chat) {
          const names = resolved.candidates.map((c) => c.name).join(", ");
          throw new Error(resolved.candidates.length ? `Several chats match: ${names}. Say which one.` : "No WhatsApp chat matches that name.");
        }
        return { chatJid: resolved.chat.jid, chatName: resolved.chat.name, text };
      }),
    preview: ({ chatJid, chatName, text }) => {
      const link = openInWhatsAppUrl(chatJid, text);
      return {
        title: `WhatsApp reply to ${chatName}`,
        body: text,
        fields: [
          { label: "Open in WhatsApp", value: link.url },
          {
            label: "Note",
            value: link.prefilled
              ? "Opens the chat with this text typed in. You press send."
              : "Group chats can't be pre-filled. Copy the text, open the group and paste it.",
          },
        ],
      };
    },
    // Approving only produces the link. The app never sends.
    execute: async ({ chatJid, text }) => openInWhatsAppUrl(chatJid, text),
  });

  const ui = options.ui;
  const sendEnabled = () => SendEnabledSchema.safeParse(host.env("WHATSAPP_SEND_ENABLED")).success;
  /** Groups too, only with WHATSAPP_SEND_GROUPS=on as well: a group is opened through WhatsApp's search by its exact name. */
  const groupsEnabled = () => SendEnabledSchema.safeParse(host.env("WHATSAPP_SEND_GROUPS")).success;
  const age = MaxDraftAgeSchema.safeParse(host.env("WHATSAPP_SEND_MAX_DRAFT_AGE_MIN"));
  const maxDraftAgeMs = (age.success ? age.data : DEFAULT_MAX_DRAFT_AGE_MIN) * 60_000;
  const draftSend = defineDraftTool({
    audience: "owner",
    privacy: "private",
    // A message to a chat that exists: the brain refuses it while who `chat` means is unclear.
    changesExisting: true,
    name: "whatsapp_draft_send",
    description:
      "Sends a WhatsApp message to one person from Majed's own number, once he approves it. Use it when Majed asks you to send or reply on WhatsApp. " +
      "The approval card shows the chat, the number and the exact text; after approval the assistant sends it from WhatsApp desktop and confirms it. " +
      "`chat` is the chat's exact name or its chat id; `text` is exactly what will be sent. Groups only when group sending is turned on, and only a group whose name no other chat shares or contains. Use whatsapp_draft instead when Majed wants to press send himself.",
    input: z.object({ chat: z.string().min(1).max(200), text: z.string().min(1).max(SEND_TEXT_MAX) }),
    payload: SendPayloadSchema,
    result: SendResultSchema,
    prepare: async ({ chat: term, text }) =>
      withReader((reader) => {
        const resolved = resolveExactChat(reader, term);
        if (!resolved.chat) {
          const names = resolved.candidates.map((c) => c.name).join(", ");
          throw new Error(
            resolved.candidates.length === 0
              ? "No WhatsApp chat matches that name."
              : `No single chat is called exactly "${term.trim()}". It could be: ${names}. Ask Majed which one he means.`,
          );
        }
        if (resolved.chat.isGroup) {
          if (!groupsEnabled()) {
            throw new Error("That is a group chat, and sending to groups is turned off (WHATSAPP_SEND_GROUPS). Use whatsapp_draft so Majed sends it himself.");
          }
          if (!GROUP_JID.test(resolved.chat.jid)) throw new Error("That group's id is not one WhatsApp uses for groups, so it cannot be sent to.");
          const lookalikes = groupLookalikes(reader, resolved.chat.jid, resolved.chat.name);
          if (lookalikes.length > 0) {
            throw new Error(
              `Another chat has the same or a similar name (${lookalikes.join(", ")}), so WhatsApp's search could open the wrong one. Use whatsapp_draft so Majed sends it himself.`,
            );
          }
        } else if (!PERSON_JID.test(resolved.chat.jid)) {
          const what = resolved.chat.jid.endsWith("@lid") ? "a WhatsApp privacy id (@lid)" : "an id that is not a phone number";
          throw new Error(`That chat is stored under ${what}, so it cannot be opened with a send link. Use whatsapp_draft so Majed sends it himself.`);
        }
        const clean = text.replace(/\r\n?/g, "\n").trim();
        if (clean.length === 0) throw new Error("The message is empty.");
        return { chatJid: resolved.chat.jid, chatName: resolved.chat.name, text: clean, draftedAt: host.now().toISOString() };
      }),
    preview: ({ chatJid, chatName, text, draftedAt }) => ({
      title: `Send on WhatsApp to ${chatName}`,
      body: text,
      fields: [
        { label: "Chat", value: chatName },
        GROUP_JID.test(chatJid) ? { label: "Group", value: "Yes: opened through WhatsApp's search by its exact name" } : { label: "Number", value: `+${PERSON_JID.exec(chatJid)?.[1] ?? chatJid}` },
        { label: "Expires", value: draftExpiry(draftedAt, maxDraftAgeMs) },
        {
          label: "On approval",
          value:
            "Opens this chat in WhatsApp desktop, checks the chat and the text on screen, presses send once and confirms it in WhatsApp's database. " +
            "If anything does not match, it stops without sending and never retries.",
        },
      ],
    }),
    // Only the gateway calls this, after Majed approved. The payload is the stored, approved one.
    execute: async (payload, ctx) =>
      sendApprovedDraft(
        {
          ui,
          steps: options.steps,
          enabled: sendEnabled,
          groupsEnabled,
          maxDraftAgeMs,
          openReader,
          dataDir: host.dataDir,
          now: () => host.now(),
          sleep: options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
          log: host.log,
          ...(options.sendTiming ? { timing: options.sendTiming } : {}),
        },
        payload,
        ctx,
      ),
  });

  const push = "push" in options ? options.push : kaguosPushSender(host);
  let watcher: Watcher | undefined;
  if ((options.startWatcher ?? true) && push && host.env("WHATSAPP_WATCHER") !== "off") {
    watcher = createWatcher(
      { reader: openReader, priority, push, cursor: fileCursorStore(host.dataDir), log: host.log },
      {
        intervalMs: options.intervalMs ?? DEFAULT_INTERVAL_MS,
        watchDir: dirname(dbPath),
        watchPrefix: basename(dbPath),
      },
    );
    watcher.start();
  }

  const doctor: DoctorCheck[] = [
    {
      name: "whatsapp desktop",
      run: async () =>
        (await isAppRunning())
          ? { status: "ok", detail: "WhatsApp desktop is running" }
          : { status: "fail", detail: "WhatsApp desktop is closed", fix: "Open WhatsApp; new messages only reach this Mac while it is open" },
    },
    {
      name: "whatsapp database",
      run: async () => {
        if (!existsSync(dbPath)) {
          return { status: "fail", detail: "ChatStorage.sqlite not found", fix: "Open WhatsApp desktop once, or set WHATSAPP_DB_PATH" };
        }
        try {
          const check = await withReader((reader) => reader.checkSchema());
          return check.ok
            ? { status: "ok", detail: "WhatsApp database readable" }
            : {
                status: "fail",
                detail: `WhatsApp changed its database: ${check.problems.slice(0, 3).join("; ")}`,
                fix: "Update the queries in packages/tools-whatsapp/src/sql.ts",
              };
        } catch {
          return {
            status: "fail",
            detail: "Cannot open the WhatsApp database",
            fix: "Give Terminal (or the brain's launcher) Full Disk Access in System Settings > Privacy & Security",
          };
        }
      },
    },
    {
      name: "whatsapp priority list",
      run: async () => {
        try {
          const size = priority().size;
          return size > 0
            ? { status: "ok", detail: `${size} priority contacts` }
            : { status: "fail", detail: "No priority contacts, so nothing will push", fix: `Add contacts to ${PRIORITY_FILE} in the assistant data folder` };
        } catch (error) {
          return { status: "fail", detail: error instanceof Error ? error.message.slice(0, 200) : "Cannot read the priority list" };
        }
      },
    },
    {
      name: "whatsapp watcher",
      run: async () => {
        if (!watcher) {
          return { status: "skip", detail: "Watcher off: needs KAGUOS_SUPABASE_URL and KAGUOS_SUPABASE_ANON_KEY for push" };
        }
        const s = watcher.status();
        if (s.lastError) return { status: "fail", detail: `Last check failed: ${s.lastError.slice(0, 200)}`, fix: "Check the push and database lines above" };
        return s.lastOkAt === undefined
          ? { status: "ok", detail: "Watcher starting" }
          : { status: "ok", detail: "Watcher checking all chats" };
      },
    },
    ...sendDoctor(
      ui,
      sendEnabled(),
      maxDraftAgeMs,
      options.steps,
      options.sendPortOwner ?? (() => findPortOwner(SEND_STEP_PORT, Number(host.env("BRAIN_PORT") ?? BRAIN_API_PORT))),
    ),
  ];

  // Off unless WHATSAPP_SEND_ENABLED=on: then the models are not offered the send tool at all.
  return {
    name: "whatsapp",
    tools: sendEnabled() ? [unread, chat, search, draft, draftSend] : [unread, chat, search, draft],
    doctor,
    // At brain start: sends a crash left half-done, reported once as failed. Never resent, never touches WhatsApp.
    interruptedDrafts: async () => reportInterrupted(host.dataDir, () => host.now()),
  };
}

/** What an approved send needs. Missing pieces are warnings: reading and drafting still work without them. */
function sendDoctor(
  ui: WhatsAppUi | undefined,
  enabled: boolean,
  maxDraftAgeMs: number,
  steps: SendSteps | undefined,
  portOwner: () => Promise<PortOwner | undefined>,
): DoctorCheck[] {
  const noUi = { status: "skip", detail: "Sending is off in this copy of the assistant (no WhatsApp UI layer)" } as const;
  // With sending off, nothing looks at WhatsApp or starts the helper.
  const off = {
    status: "skip",
    detail: "Not checked: sending is off. To turn it on, set WHATSAPP_SEND_ENABLED=on in .env.local and restart the brain",
  } as const;
  const allowFix = `System Settings > Privacy & Security > Accessibility: add ${HELPER_NAME} (helpers/whatsapp-send/.build/WhatsAppSendHelper.app) and switch it on`;
  /** "yes", "no", "missing" when the helper is not built, or "mismatch" when the helper path holds another app. */
  const permission = async (): Promise<"yes" | "no" | "missing" | "mismatch"> => {
    if (!ui) return "no";
    try {
      return (await ui.accessibilityAllowed()) ? "yes" : "no";
    } catch (error) {
      if (error instanceof HelperMismatchError) return "mismatch";
      return error instanceof HelperMissingError ? "missing" : "no";
    }
  };
  return [
    {
      name: "whatsapp send",
      run: async () =>
        enabled
          ? { status: "ok", detail: `Sending is on: approved sends go out from WhatsApp desktop; send drafts expire after ${Math.round(maxDraftAgeMs / 60_000)} min` }
          : {
              status: "skip",
              detail: `Sending is off: no send tool is offered and the brain refuses every helper step. This does not disarm the helper: to disarm it, switch ${HELPER_NAME} off in System Settings > Privacy & Security > Accessibility`,
              fix: "To turn sending on: set WHATSAPP_SEND_ENABLED=on in .env.local and restart the brain (see the by-hand steps for the first test send)",
            },
    },
    {
      // The helper acts only for the brain launchd started, and finds the brain on this port.
      name: "whatsapp send port",
      run: async () => {
        if (!ui) return noUi;
        if (!steps) return { status: "skip", detail: "No send-step endpoint in this copy of the assistant" };
        // The brain takes the port again if it does not hold it (a failed start-up listen). pnpm run doctor never does.
        if (!steps.listening && steps.mayListen) await steps.listen();
        if (steps.listening) return { status: "ok", detail: `This brain holds the send helper's port (127.0.0.1:${SEND_STEP_PORT})` };
        const owner = await portOwner().catch(() => undefined);
        if (owner?.brain) return { status: "ok", detail: `The send helper's port ${SEND_STEP_PORT} is held by the brain (pid ${owner.pid})` };
        if (owner) {
          return warn(
            `Port ${SEND_STEP_PORT} is held by another program (pid ${owner.pid}), so approved sends stop before sending; the helper refuses to work for it`,
            `Find out what pid ${owner.pid} is and stop it, then restart the brain so it holds the port again`,
          );
        }
        return warn(`Nothing holds port ${SEND_STEP_PORT}: the brain is not running, or could not take it`, "Restart the brain: launchctl kickstart -k gui/$(id -u)/com.majed.assistant.brain");
      },
    },
    {
      name: "whatsapp send app",
      run: async () => {
        if (!ui) return noUi;
        if (!enabled) return off;
        return (await ui.installed())
          ? { status: "ok", detail: "WhatsApp desktop is installed" }
          : warn("WhatsApp desktop is not installed, so approved WhatsApp sends cannot go out", "Install WhatsApp from the Mac App Store and sign in");
      },
    },
    {
      name: "whatsapp send permission",
      run: async () => {
        if (!ui) return noUi;
        if (!enabled) return off;
        const state = await permission();
        if (state === "mismatch") {
          return warn(`The app at the send helper path is not ${HELPER_NAME}, so approved sends stop before sending`, `Unset WHATSAPP_SEND_HELPER_PATH, or point it at a build of ${HELPER_BUILD}`);
        }
        if (state === "missing") {
          return warn("The WhatsApp send helper is not built, so approved sends stop before sending", `Run ${HELPER_BUILD}, then ${allowFix}`);
        }
        return state === "yes"
          ? { status: "ok", detail: `Accessibility allowed for ${HELPER_NAME} only. Node needs no permission: remove node from that list if it is there` }
          : warn(
              `${HELPER_NAME} does not have the Accessibility permission, so approved sends stop before sending. If it is still listed and on, a rebuild changed its signature and the old entry no longer matches`,
              `In System Settings > Privacy & Security > Accessibility: remove ${HELPER_NAME} with the minus button, then add it again (helpers/whatsapp-send/.build/WhatsAppSendHelper.app) and switch it on. Remove node from that list if it is there`,
            );
      },
    },
    {
      name: "whatsapp send window",
      run: async () => {
        if (!ui) return noUi;
        if (!enabled) return off;
        if (!(await ui.running())) return { status: "skip", detail: "WhatsApp desktop is closed (see whatsapp desktop)" };
        if ((await permission()) !== "yes") return { status: "skip", detail: "Not checked: needs the Accessibility permission above" };
        try {
          return (await ui.windowFound())
            ? { status: "ok", detail: "WhatsApp's window can be found" }
            : warn("WhatsApp is open but its window cannot be found", "Open WhatsApp's main window; if it is open, WhatsApp changed its window: update helpers/whatsapp-send");
        } catch (error) {
          return warn(`Could not look for WhatsApp's window: ${error instanceof Error ? error.message.slice(0, 150) : "unknown error"}`, "Update helpers/whatsapp-send");
        }
      },
    },
  ];
}

/** The brain's package: the only one with the real screen steps, so an approved send can go out. */
export const createToolPackage: ToolPackageFactory = (host) => {
  const app = host.env("WHATSAPP_SEND_HELPER_PATH");
  // Only the brain service itself sets this (apps/brain main.ts). pnpm run doctor and anything else never take the port.
  const isBrain = host.env(BRAIN_PROCESS_ENV) === "brain";
  const steps = createSendSteps({
    port: SEND_STEP_PORT,
    now: () => host.now(),
    log: host.log,
    // With sending off the brain still holds the port, and refuses every step.
    enabled: () => SendEnabledSchema.safeParse(host.env("WHATSAPP_SEND_ENABLED")).success,
    mayListen: isBrain,
  });
  // The brain holds the helper's port from every start, sending on or off, and takes it again at each doctor
  // run and each send if it ever lost it.
  if (isBrain) void steps.listen();
  return createWhatsAppPackage(host, { ui: macWhatsAppUi(app ? { app } : {}), steps });
};
