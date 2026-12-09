/**
 * Every SQL statement this package runs against WhatsApp's database lives in
 * this file. The layout is not an official API: if a WhatsApp update changes
 * it, `pnpm run doctor` fails on "whatsapp database" and the fix is here only.
 *
 * Dates are Core Data seconds (since 2001-01-01). Nothing here writes.
 */

/** The columns the queries below use. The doctor check compares against this. */
export const REQUIRED_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  ZWACHATSESSION: ["Z_PK", "ZCONTACTJID", "ZPARTNERNAME", "ZSESSIONTYPE", "ZUNREADCOUNT", "ZLASTMESSAGEDATE", "ZARCHIVED"],
  ZWAMESSAGE: [
    "Z_PK",
    "ZCHATSESSION",
    "ZISFROMME",
    "ZMESSAGEDATE",
    "ZTEXT",
    "ZMESSAGETYPE",
    "ZFROMJID",
    "ZPUSHNAME",
    "ZGROUPMEMBER",
  ],
  ZWAGROUPMEMBER: ["Z_PK", "ZMEMBERJID", "ZCONTACTNAME"],
};

/** Group chats have ZSESSIONTYPE 1. Status and broadcast lists are never chats we read. */
export const GROUP_SESSION_TYPE = 1;
const NOT_STATUS = "c.ZCONTACTJID NOT LIKE 'status@%' AND c.ZCONTACTJID NOT LIKE '%@broadcast'";

const CHAT_COLUMNS = `
  c.Z_PK AS pk, c.ZCONTACTJID AS jid, c.ZPARTNERNAME AS name, c.ZSESSIONTYPE AS sessionType,
  c.ZUNREADCOUNT AS unread, c.ZLASTMESSAGEDATE AS lastAt`;

const MESSAGE_FROM = `
  FROM ZWAMESSAGE m
  JOIN ZWACHATSESSION c ON c.Z_PK = m.ZCHATSESSION
  LEFT JOIN ZWAGROUPMEMBER g ON g.Z_PK = m.ZGROUPMEMBER`;

const SENDER_NAME = `CASE WHEN c.ZSESSIONTYPE = ${GROUP_SESSION_TYPE}
  THEN COALESCE(g.ZCONTACTNAME, m.ZPUSHNAME) ELSE c.ZPARTNERNAME END`;
const SENDER_JID = "CASE WHEN c.ZSESSIONTYPE = 1 THEN g.ZMEMBERJID ELSE c.ZCONTACTJID END";

export const SQL = {
  /** Chats with an unread count, which covers all time. The reader narrows it to a time window. */
  unreadChats: `SELECT ${CHAT_COLUMNS} FROM ZWACHATSESSION c
    WHERE c.ZUNREADCOUNT > 0 AND COALESCE(c.ZARCHIVED, 0) = 0 AND ${NOT_STATUS}
    ORDER BY c.ZLASTMESSAGEDATE DESC LIMIT ?`,

  /** Exact JID, or a name containing the search words. Params: jid, like, jid, limit. */
  findChats: `SELECT ${CHAT_COLUMNS} FROM ZWACHATSESSION c
    WHERE ${NOT_STATUS} AND (c.ZCONTACTJID = ? OR c.ZPARTNERNAME LIKE ? ESCAPE '\\')
    ORDER BY (c.ZCONTACTJID = ?) DESC, c.ZLASTMESSAGEDATE DESC LIMIT ?`,

  chatByJid: `SELECT ${CHAT_COLUMNS} FROM ZWACHATSESSION c WHERE c.ZCONTACTJID = ? AND ${NOT_STATUS}`,

  /**
   * When the unread messages of one chat were sent, newest first, without their text. The unread ones are
   * the newest incoming messages, as many as the chat's unread count. Params: chat pk, unread count.
   */
  unreadDates: `SELECT m.ZMESSAGEDATE AS at FROM ZWAMESSAGE m
    WHERE m.ZCHATSESSION = ? AND COALESCE(m.ZISFROMME, 0) = 0
    ORDER BY m.ZMESSAGEDATE DESC, m.Z_PK DESC LIMIT ?`,

  /** Newest first. Params: chat pk, since, since, until, until (Core Data seconds or null), limit. */
  chatMessages: `SELECT m.Z_PK AS pk, m.ZISFROMME AS fromMe, m.ZMESSAGEDATE AS at, m.ZTEXT AS text,
      m.ZMESSAGETYPE AS type, ${SENDER_NAME} AS senderName, ${SENDER_JID} AS senderJid
    ${MESSAGE_FROM}
    WHERE m.ZCHATSESSION = ?
      AND (? IS NULL OR m.ZMESSAGEDATE >= ?)
      AND (? IS NULL OR m.ZMESSAGEDATE < ?)
    ORDER BY m.ZMESSAGEDATE DESC, m.Z_PK DESC LIMIT ?`,

  /**
   * Params: like-or-null, person-like-or-null, since, until (Core Data seconds
   * or null), limit. Only messages with text can match a text search.
   */
  search: `SELECT m.Z_PK AS pk, m.ZISFROMME AS fromMe, m.ZMESSAGEDATE AS at, m.ZTEXT AS text,
      m.ZMESSAGETYPE AS type, c.ZCONTACTJID AS chatJid, c.ZPARTNERNAME AS chatName,
      ${SENDER_NAME} AS senderName, ${SENDER_JID} AS senderJid
    ${MESSAGE_FROM}
    WHERE ${NOT_STATUS}
      AND (? IS NULL OR m.ZTEXT LIKE ? ESCAPE '\\')
      AND (? IS NULL OR c.ZPARTNERNAME LIKE ? ESCAPE '\\' OR ${SENDER_NAME} LIKE ? ESCAPE '\\')
      AND (? IS NULL OR m.ZMESSAGEDATE >= ?)
      AND (? IS NULL OR m.ZMESSAGEDATE < ?)
    ORDER BY m.ZMESSAGEDATE DESC, m.Z_PK DESC LIMIT ?`,

  /**
   * The watcher's query. It never selects message text, so the watcher cannot
   * store, log or push it even by mistake. Params: after pk, limit.
   */
  incomingSince: `SELECT m.Z_PK AS pk, m.ZMESSAGEDATE AS at, c.ZCONTACTJID AS chatJid,
      c.ZPARTNERNAME AS chatName, c.ZSESSIONTYPE AS sessionType,
      ${SENDER_NAME} AS senderName, ${SENDER_JID} AS senderJid
    ${MESSAGE_FROM}
    WHERE m.Z_PK > ? AND COALESCE(m.ZISFROMME, 0) = 0 AND ${NOT_STATUS}
    ORDER BY m.Z_PK ASC LIMIT ?`,

  maxMessagePk: "SELECT COALESCE(MAX(Z_PK), 0) AS maxPk FROM ZWAMESSAGE",

  /**
   * After an approved send: my own messages in one chat newer than a message id, to confirm the send
   * really went into WhatsApp. Params: chat jid, after pk.
   */
  outgoingAfter: `SELECT m.Z_PK AS pk, m.ZMESSAGEDATE AS at, m.ZTEXT AS text
    FROM ZWAMESSAGE m JOIN ZWACHATSESSION c ON c.Z_PK = m.ZCHATSESSION
    WHERE c.ZCONTACTJID = ? AND m.ZISFROMME = 1 AND m.Z_PK > ?
    ORDER BY m.Z_PK ASC LIMIT 20`,
} as const;
