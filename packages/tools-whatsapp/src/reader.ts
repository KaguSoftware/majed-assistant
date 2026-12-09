/**
 * Read-only reader on WhatsApp desktop's local database (ChatStorage.sqlite).
 * It opens the file read-only, never logs in to WhatsApp, and never writes.
 * Rows are checked with zod at this boundary; SQL lives in sql.ts.
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { z } from "zod";
import { GROUP_SESSION_TYPE, REQUIRED_COLUMNS, SQL } from "./sql.js";

export const DEFAULT_DB_PATH = join(
  homedir(),
  "Library/Group Containers/group.net.whatsapp.WhatsApp.shared/ChatStorage.sqlite",
);
const CORE_DATA_EPOCH_SECONDS = 978_307_200;
/** How many unread chats are looked at before a time window narrows them down. */
const UNREAD_SCAN = 200;

const str = z.string().nullable();
const num = z.number().nullable();
const ChatRow = z.object({ pk: z.number(), jid: z.string(), name: str, sessionType: num, unread: num, lastAt: num });
const MessageRow = z.object({
  pk: z.number(),
  fromMe: num,
  at: num,
  text: str,
  type: num,
  senderName: str,
  senderJid: str,
});
const AtRow = z.object({ at: num });
const OutgoingRow = z.object({ pk: z.number(), at: num, text: str });
const SearchRow = MessageRow.extend({ chatJid: z.string(), chatName: str });
const IncomingRow = z.object({
  pk: z.number(),
  at: num,
  chatJid: z.string(),
  chatName: str,
  sessionType: num,
  senderName: str,
  senderJid: str,
});

export interface Chat {
  jid: string;
  name: string;
  isGroup: boolean;
  unreadCount: number;
  lastMessageAt: string | null;
}
export interface Message {
  id: number;
  sentAt: string | null;
  fromMe: boolean;
  /** Null for photos, voice notes and other messages without text. */
  text: string | null;
  sender: string;
}
export interface FoundMessage extends Message {
  chatJid: string;
  chatName: string;
}
/** What the watcher sees. There is deliberately no text field. */
export interface IncomingMessage {
  id: number;
  chatJid: string;
  chatName: string;
  isGroup: boolean;
  /** Phone number part of the sender's JID, digits only; null when unknown. */
  senderNumber: string | null;
  senderName: string;
}
export interface SearchQuery {
  text?: string | undefined;
  person?: string | undefined;
  /** ISO timestamps. `since` is inclusive, `until` exclusive. */
  since?: string | undefined;
  until?: string | undefined;
  limit: number;
}
/** One of my own messages, read back to confirm an approved send. */
export interface OutgoingMessage {
  id: number;
  sentAt: string | null;
  text: string | null;
}
export type SchemaCheck = { ok: true } | { ok: false; problems: string[] };
/** ISO timestamps. `since` is inclusive, `until` exclusive. */
export interface TimeWindow {
  since?: string | undefined;
  until?: string | undefined;
}

export interface WhatsAppReader {
  checkSchema(): SchemaCheck;
  /**
   * Chats with unread messages. With a window, `unreadCount` counts only the unread messages sent inside
   * it, and chats with none there are left out, so weeks-old unread messages never show up for "today".
   */
  unreadChats(limit: number, window?: TimeWindow): Chat[];
  /** Chats whose JID is `term` or whose name contains it. At most 6. */
  /** Chats matching `term`, newest first. 6 by default, enough to list candidates to choose from. */
  findChats(term: string, limit?: number): Chat[];
  /** The chat with exactly this JID, if WhatsApp has it. */
  chatByJid(chatJid: string): Chat | undefined;
  /** My own messages in one chat with an id above `afterId`, oldest first. */
  outgoingAfter(chatJid: string, afterId: number): OutgoingMessage[];
  /** Newest first, only inside the window when one is given. */
  chatMessages(chatJid: string, limit: number, window?: TimeWindow): Message[];
  search(query: SearchQuery): FoundMessage[];
  incomingSince(afterId: number, limit: number): IncomingMessage[];
  maxMessageId(): number;
  close(): void;
}

const toIso = (coreData: number | null): string | null =>
  coreData === null ? null : new Date((coreData + CORE_DATA_EPOCH_SECONDS) * 1000).toISOString();
const toCoreData = (iso: string | undefined): number | null =>
  iso === undefined ? null : Date.parse(iso) / 1000 - CORE_DATA_EPOCH_SECONDS;
const likePattern = (term: string) => `%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
const numberOf = (jid: string | null): string | null => {
  const digits = jid?.split("@")[0]?.replace(/\D/g, "");
  return digits ? digits : null;
};

export function openWhatsAppReader(dbPath: string = DEFAULT_DB_PATH): WhatsAppReader {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  db.exec("PRAGMA query_only = 1");

  function rows<T>(schema: z.ZodType<T>, sql: string, ...params: SQLInputValue[]): T[] {
    return db
      .prepare(sql)
      .all(...params)
      .map((row) => schema.parse(row));
  }

  const chat = (r: z.infer<typeof ChatRow>): Chat => ({
    jid: r.jid,
    name: r.name?.trim() || numberOf(r.jid) || r.jid,
    isGroup: r.sessionType === GROUP_SESSION_TYPE,
    unreadCount: r.unread ?? 0,
    lastMessageAt: toIso(r.lastAt),
  });
  const message = (r: z.infer<typeof MessageRow>): Message => ({
    id: r.pk,
    sentAt: toIso(r.at),
    fromMe: r.fromMe === 1,
    text: r.text?.trim() ? r.text : null,
    sender: r.fromMe === 1 ? "me" : r.senderName?.trim() || numberOf(r.senderJid) || "unknown",
  });

  return {
    checkSchema() {
      const problems: string[] = [];
      for (const [table, columns] of Object.entries(REQUIRED_COLUMNS)) {
        const present = new Set(
          db
            .prepare(`PRAGMA table_info(${table})`)
            .all()
            .map((r) => String(r.name)),
        );
        if (present.size === 0) problems.push(`table ${table} is missing`);
        else for (const column of columns) if (!present.has(column)) problems.push(`${table}.${column} is missing`);
      }
      return problems.length === 0 ? { ok: true } : { ok: false, problems };
    },
    unreadChats(limit, window) {
      const since = toCoreData(window?.since);
      const until = toCoreData(window?.until);
      const found = rows(ChatRow, SQL.unreadChats, since === null && until === null ? limit : UNREAD_SCAN).map((r) => {
        if (since === null && until === null) return chat(r);
        const dates = rows(AtRow, SQL.unreadDates, r.pk, r.unread ?? 0);
        const inside = dates.filter((d) => d.at !== null && (since === null || d.at >= since) && (until === null || d.at < until));
        return { ...chat(r), unreadCount: inside.length };
      });
      return found.filter((c) => c.unreadCount > 0).slice(0, limit);
    },
    findChats(term, limit = 6) {
      const like = likePattern(term);
      return rows(ChatRow, SQL.findChats, term, like, term, limit).map(chat);
    },
    chatByJid(chatJid) {
      const found = rows(ChatRow, SQL.chatByJid, chatJid)[0];
      return found ? chat(found) : undefined;
    },
    outgoingAfter: (chatJid, afterId) =>
      rows(OutgoingRow, SQL.outgoingAfter, chatJid, afterId).map((r) => ({ id: r.pk, sentAt: toIso(r.at), text: r.text })),
    chatMessages: (chatJid, limit, window) => {
      const found = rows(ChatRow, SQL.chatByJid, chatJid)[0];
      if (!found) return [];
      const since = toCoreData(window?.since);
      const until = toCoreData(window?.until);
      return rows(MessageRow, SQL.chatMessages, found.pk, since, since, until, until, limit).map(message);
    },
    search(query) {
      const text = query.text?.trim() ? likePattern(query.text.trim()) : null;
      const person = query.person?.trim() ? likePattern(query.person.trim()) : null;
      const since = toCoreData(query.since);
      const until = toCoreData(query.until);
      return rows(
        SearchRow,
        SQL.search,
        text,
        text,
        person,
        person,
        person,
        since,
        since,
        until,
        until,
        query.limit,
      ).map((r) => ({ ...message(r), chatJid: r.chatJid, chatName: r.chatName?.trim() || numberOf(r.chatJid) || r.chatJid }));
    },
    incomingSince: (afterId, limit) =>
      rows(IncomingRow, SQL.incomingSince, afterId, limit).map((r) => ({
        id: r.pk,
        chatJid: r.chatJid,
        chatName: r.chatName?.trim() || numberOf(r.chatJid) || r.chatJid,
        isGroup: r.sessionType === GROUP_SESSION_TYPE,
        senderNumber: numberOf(r.senderJid),
        senderName: r.senderName?.trim() || numberOf(r.senderJid) || "someone",
      })),
    maxMessageId: () => z.object({ maxPk: z.number() }).parse(db.prepare(SQL.maxMessagePk).get()).maxPk,
    close: () => db.close(),
  };
}
