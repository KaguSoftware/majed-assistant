/**
 * Builds a fixture copy of WhatsApp's database for tests, with the same table
 * and column names as the real one and invented people and messages. Tests
 * never open the real database.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const CORE_DATA_EPOCH_SECONDS = 978_307_200;
export const coreData = (iso: string): number => Date.parse(iso) / 1000 - CORE_DATA_EPOCH_SECONDS;

export const PARSA = "905551110001@s.whatsapp.net";
export const LEYLA = "905551110002@s.whatsapp.net";
export const SALES_GROUP = "120363000000000001@g.us";
export const BIG_CLIENT = "905551110003@s.whatsapp.net";

const SCHEMA = `
  CREATE TABLE ZWACHATSESSION (Z_PK INTEGER PRIMARY KEY, ZCONTACTJID TEXT, ZPARTNERNAME TEXT,
    ZSESSIONTYPE INTEGER, ZUNREADCOUNT INTEGER, ZLASTMESSAGEDATE REAL, ZARCHIVED INTEGER);
  CREATE TABLE ZWAGROUPMEMBER (Z_PK INTEGER PRIMARY KEY, ZMEMBERJID TEXT, ZCONTACTNAME TEXT);
  CREATE TABLE ZWAMESSAGE (Z_PK INTEGER PRIMARY KEY, ZCHATSESSION INTEGER, ZISFROMME INTEGER,
    ZMESSAGEDATE REAL, ZTEXT TEXT, ZMESSAGETYPE INTEGER, ZFROMJID TEXT, ZPUSHNAME TEXT, ZGROUPMEMBER INTEGER);
`;

export interface FixtureDb {
  path: string;
  addMessage(m: { chat: string; text: string | null; at: string; fromMe?: boolean; member?: number }): number;
  /** Adds a chat (a person unless `group`), for tests that need one the base fixture lacks. */
  addChat(c: { jid: string; name: string; group?: boolean; at?: string }): void;
  close(): void;
}

export function createFixtureDb(options: { withSchema?: boolean } = {}): FixtureDb {
  const path = join(mkdtempSync(join(tmpdir(), "wa-fixture-")), "ChatStorage.sqlite");
  const db = new DatabaseSync(path);
  if (options.withSchema === false) db.exec("CREATE TABLE ZWACHATSESSION (Z_PK INTEGER PRIMARY KEY)");
  else db.exec(SCHEMA);
  if (options.withSchema !== false) {
    const chat = db.prepare("INSERT INTO ZWACHATSESSION VALUES (?, ?, ?, ?, ?, ?, ?)");
    chat.run(1, PARSA, "Parsa", 0, 2, coreData("2026-12-04T10:00:00Z"), 0);
    chat.run(2, LEYLA, "Leyla", 0, 0, coreData("2026-12-04T09:00:00Z"), 0);
    chat.run(3, SALES_GROUP, "Sales team", 1, 3, coreData("2026-12-04T11:00:00Z"), 0);
    chat.run(4, BIG_CLIENT, "Big Client Ltd", 0, 1, coreData("2026-12-04T12:00:00Z"), 1);
    chat.run(5, "status@broadcast", "Status", 3, 9, coreData("2026-12-04T12:30:00Z"), 0);
    db.prepare("INSERT INTO ZWAGROUPMEMBER VALUES (?, ?, ?)").run(1, PARSA, "Parsa");
    db.prepare("INSERT INTO ZWAGROUPMEMBER VALUES (?, ?, ?)").run(2, "905559990009@s.whatsapp.net", "Stranger");
  }
  const insertSql = "INSERT INTO ZWAMESSAGE VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)";
  let next = 1;
  const chatIds: Record<string, number> = { [PARSA]: 1, [LEYLA]: 2, [SALES_GROUP]: 3, [BIG_CLIENT]: 4, "status@broadcast": 5 };
  const api: FixtureDb = {
    path,
    addMessage({ chat, text, at, fromMe = false, member }) {
      const pk = next++;
      db.prepare(insertSql).run(pk, chatIds[chat] ?? 0, fromMe ? 1 : 0, coreData(at), text, text === null ? 1 : 0, chat, null, member ?? null);
      return pk;
    },
    addChat({ jid, name, group = false, at = "2026-12-04T08:00:00Z" }) {
      const pk = Math.max(0, ...Object.values(chatIds)) + 1;
      db.prepare("INSERT INTO ZWACHATSESSION VALUES (?, ?, ?, ?, ?, ?, ?)").run(pk, jid, name, group ? 1 : 0, 0, coreData(at), 0);
      chatIds[jid] = pk;
    },
    close: () => void (db.isOpen && db.close()),
  };
  if (options.withSchema !== false) {
    api.addMessage({ chat: PARSA, text: "Can you send the invoice?", at: "2026-12-04T09:58:00Z" });
    api.addMessage({ chat: PARSA, text: "The address is 12 Rose Street", at: "2026-12-04T10:00:00Z" });
    api.addMessage({ chat: LEYLA, text: "See you at 8", at: "2026-12-04T09:00:00Z" });
    api.addMessage({ chat: LEYLA, text: "Sounds good", at: "2026-12-04T09:01:00Z", fromMe: true });
    api.addMessage({ chat: SALES_GROUP, text: "Lead from the fair", at: "2026-12-04T10:30:00Z", member: 2 });
    api.addMessage({ chat: SALES_GROUP, text: "I will call them", at: "2026-12-04T11:00:00Z", member: 1 });
    api.addMessage({ chat: BIG_CLIENT, text: "Old archived thread", at: "2026-12-04T12:00:00Z" });
    api.addMessage({ chat: "status@broadcast", text: "Status update", at: "2026-12-04T12:30:00Z" });
    api.addMessage({ chat: LEYLA, text: null, at: "2026-12-04T13:00:00Z" });
  }
  return api;
}
