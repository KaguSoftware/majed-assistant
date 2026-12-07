import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, dirname } from "node:path";
import { promisify } from "node:util";
import {
  defineDraftTool,
  defineReadTool,
  sinceBeforeUntil,
  TimeWindowShape,
  WINDOW_ORDER,
  type DoctorCheck,
  type HostServices,
  type ToolPackage,
  type ToolPackageFactory,
} from "@assistant/mcp-server";
import { z } from "zod";
import { DRAFT_TEXT_MAX, openInWhatsAppUrl } from "./draft.js";
import { loadPriorityList, PRIORITY_FILE, type PriorityList } from "./priority.js";
import { kaguosPushSender, type PushSender } from "./push.js";
import { DEFAULT_DB_PATH, openWhatsAppReader, type Chat, type WhatsAppReader } from "./reader.js";
import { createWatcher, DEFAULT_INTERVAL_MS, fileCursorStore, type Watcher } from "./watcher.js";

export interface WhatsAppOptions {
  openReader?: () => WhatsAppReader;
  isAppRunning?: () => Promise<boolean>;
  push?: PushSender | undefined;
  /** Start the all-chats watcher. The real package starts it when push is configured. */
  startWatcher?: boolean;
  intervalMs?: number;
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

const run = promisify(execFile);
async function whatsAppDesktopRunning(): Promise<boolean> {
  try {
    await run("pgrep", ["-x", "WhatsApp"]);
    return true;
  } catch {
    return false;
  }
}

type Resolved = { chat: Chat } | { chat: undefined; candidates: Chat[] };
function resolveChat(reader: WhatsAppReader, term: string): Resolved {
  const found = reader.findChats(term.trim());
  const exact = found.find((c) => c.jid === term.trim());
  if (exact) return { chat: exact };
  if (found.length === 1 && found[0]) return { chat: found[0] };
  return { chat: undefined, candidates: found };
}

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
  ];

  return { name: "whatsapp", tools: [unread, chat, search, draft], doctor };
}

export const createToolPackage: ToolPackageFactory = (host) => createWhatsAppPackage(host);
