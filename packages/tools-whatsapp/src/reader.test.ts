import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { openWhatsAppReader, type WhatsAppReader } from "./reader.js";
import { createFixtureDb, LEYLA, PARSA, SALES_GROUP, type FixtureDb } from "./testing/fixture-db.js";

let fixture: FixtureDb;
let reader: WhatsAppReader;
const open = (options?: Parameters<typeof createFixtureDb>[0]) => {
  fixture = createFixtureDb(options);
  reader = openWhatsAppReader(fixture.path);
  return reader;
};
afterEach(() => {
  reader?.close();
  fixture?.close();
});

describe("whatsapp reader", () => {
  it("returns unread chats from fixture db, newest first, without archived chats or status", () => {
    open();
    const chats = reader.unreadChats(10);
    expect(chats.map((c) => c.name)).toEqual(["Sales team", "Parsa"]);
    expect(chats[0]).toMatchObject({ isGroup: true, unreadCount: 3, jid: SALES_GROUP });
    expect(chats[0]?.lastMessageAt).toBe("2026-12-04T11:00:00.000Z");
  });

  it("returns a chat's messages newest first with who sent each one", () => {
    open();
    const messages = reader.chatMessages(LEYLA, 10);
    expect(messages.map((m) => [m.sender, m.text])).toEqual([
      ["Leyla", null],
      ["me", "Sounds good"],
      ["Leyla", "See you at 8"],
    ]);
  });

  it("names the sender of a group message from the group member table", () => {
    open();
    const [latest, earlier] = reader.chatMessages(SALES_GROUP, 5);
    expect(latest?.sender).toBe("Parsa");
    expect(earlier?.sender).toBe("Stranger");
  });

  it("finds a chat by part of its name and by exact id", () => {
    open();
    expect(reader.findChats("pars").map((c) => c.jid)).toEqual([PARSA]);
    expect(reader.findChats(LEYLA).map((c) => c.name)).toEqual(["Leyla"]);
  });

  it("treats % and _ in a search as plain characters", () => {
    open();
    expect(reader.findChats("%")).toEqual([]);
    expect(reader.search({ text: "%", limit: 5 })).toEqual([]);
  });

  it("searches messages by words, person and date range", () => {
    open();
    expect(reader.search({ text: "address", limit: 5 }).map((m) => m.text)).toEqual(["The address is 12 Rose Street"]);
    expect(reader.search({ person: "Stranger", limit: 5 }).map((m) => m.text)).toEqual(["Lead from the fair"]);
    const early = reader.search({ since: "2026-12-04T09:00:00Z", until: "2026-12-04T09:30:00Z", limit: 10 });
    expect(early.map((m) => m.text)).toEqual(["Sounds good", "See you at 8"]);
  });

  it("never returns status broadcast messages from search", () => {
    open();
    expect(reader.search({ text: "Status update", limit: 5 })).toEqual([]);
  });

  it("incoming messages for the watcher carry no text at all", () => {
    open();
    const incoming = reader.incomingSince(0, 50);
    expect(incoming.length).toBeGreaterThan(0);
    for (const message of incoming) expect(Object.keys(message)).not.toContain("text");
    expect(JSON.stringify(incoming)).not.toContain("invoice");
  });

  it("incoming messages skip my own messages and status broadcasts", () => {
    open();
    // 4 is my own "Sounds good", 8 is a status update.
    expect(reader.incomingSince(0, 50).map((m) => m.id)).toEqual([1, 2, 3, 5, 6, 7, 9]);
  });

  it("incoming messages only include newer ones and give the sender's number", () => {
    open();
    const last = reader.maxMessageId();
    const id = fixture.addMessage({ chat: PARSA, text: "ping", at: "2026-12-05T08:00:00Z" });
    expect(reader.incomingSince(last, 10)).toEqual([
      expect.objectContaining({ id, senderNumber: "905551110001", senderName: "Parsa", isGroup: false }),
    ]);
  });

  it("leaves the database file byte for byte unchanged after reading", () => {
    open();
    const before = readFileSync(fixture.path);
    reader.unreadChats(10);
    reader.search({ text: "a", limit: 10 });
    reader.incomingSince(0, 10);
    reader.close();
    expect(readFileSync(fixture.path).equals(before)).toBe(true);
    reader = openWhatsAppReader(fixture.path);
  });

  it("finds a chat by its exact JID, and nothing for a JID WhatsApp does not have", () => {
    open();
    expect(reader.chatByJid(PARSA)).toMatchObject({ name: "Parsa", isGroup: false });
    expect(reader.chatByJid("900000000000@s.whatsapp.net")).toBeUndefined();
  });

  it("lists only my own messages in one chat after a message id, for confirming a send", () => {
    open();
    const last = reader.maxMessageId();
    fixture.addMessage({ chat: PARSA, text: "incoming, not mine", at: "2026-12-05T09:00:00Z" });
    fixture.addMessage({ chat: LEYLA, text: "mine, other chat", at: "2026-12-05T09:00:00Z", fromMe: true });
    const mine = fixture.addMessage({ chat: PARSA, text: "On my way", at: "2026-12-05T09:00:01Z", fromMe: true });
    expect(reader.outgoingAfter(PARSA, last)).toEqual([{ id: mine, sentAt: "2026-12-05T09:00:01.000Z", text: "On my way" }]);
    expect(reader.outgoingAfter(PARSA, mine)).toEqual([]);
  });

  it("schema check passes on the fixture and names what is missing when WhatsApp changes the layout", () => {
    open();
    expect(reader.checkSchema()).toEqual({ ok: true });
    open({ withSchema: false });
    const check = reader.checkSchema();
    expect(check.ok).toBe(false);
    if (!check.ok) expect(check.problems).toContain("table ZWAMESSAGE is missing");
  });
});
