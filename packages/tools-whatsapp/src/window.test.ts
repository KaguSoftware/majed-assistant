import { InMemoryDraftStore, ToolGateway } from "@assistant/mcp-server";
import { fakeContext, fakeHost } from "@assistant/mcp-server/testing";
import { mkdtempSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createWhatsAppPackage } from "./index.js";
import { openWhatsAppReader } from "./reader.js";
import { coreData, createFixtureDb, LEYLA, PARSA, type FixtureDb } from "./testing/fixture-db.js";

let fixture: FixtureDb;
afterEach(() => fixture?.close());

/** The fixture's clock is 2026-12-05 09:00 UTC; its messages are from 2026-12-04. */
function setup(now = "2026-12-05T09:00:00Z") {
  fixture = createFixtureDb();
  const pkg = createWhatsAppPackage(fakeHost({ dataDir: mkdtempSync(join(tmpdir(), "wa-data-")), now: () => new Date(now) }), {
    openReader: () => openWhatsAppReader(fixture.path),
    push: undefined,
  });
  return { pkg, gateway: new ToolGateway({ packages: [pkg], store: new InMemoryDraftStore() }) };
}

type Unread = { since: string; until: string | null; chats: Array<{ name: string; unreadCount: number }> };
async function unread(gateway: ToolGateway, input: unknown): Promise<Unread> {
  const result = await gateway.call("whatsapp_unread", input, fakeContext());
  if (!result.ok || result.kind !== "read") throw new Error(JSON.stringify(result));
  return result.output as Unread;
}

/** Writes old unread messages into the fixture through a second connection, as WhatsApp itself would. */
function plantOldUnread(chat: string, chatPk: number, unreadCount: number, oldAt: string[]) {
  for (const at of oldAt) fixture.addMessage({ chat, text: "old unread message", at });
  const db = new DatabaseSync(fixture.path);
  db.prepare("UPDATE ZWACHATSESSION SET ZUNREADCOUNT = ? WHERE Z_PK = ?").run(unreadCount, chatPk);
  db.close();
}

describe("whatsapp_unread: time window", () => {
  it("whatsapp_unread: weeks-old unread messages never show up for today", async () => {
    const { gateway } = setup();
    // Leyla's chat holds only two unread messages from November.
    const db = new DatabaseSync(fixture.path);
    db.exec("DELETE FROM ZWAMESSAGE WHERE ZCHATSESSION = 2");
    db.prepare("UPDATE ZWACHATSESSION SET ZLASTMESSAGEDATE = ? WHERE Z_PK = 2").run(coreData("2026-11-11T08:00:00Z"));
    db.close();
    plantOldUnread(LEYLA, 2, 2, ["2026-11-10T08:00:00Z", "2026-11-11T08:00:00Z"]);
    // Without a window the old unread chat is listed: the count in the database covers all time.
    const all = await unread(gateway, { since: "2026-01-01T00:00:00Z" });
    expect(all.chats.map((c) => c.name)).toContain("Leyla");
    const out = await unread(gateway, { since: "2026-12-04T00:00:00Z", until: "2026-12-05T00:00:00Z" });
    expect(out.chats.map((c) => c.name).sort()).toEqual(["Parsa", "Sales team"]);
  });

  it("whatsapp_unread: unreadCount counts only the unread messages inside the window", async () => {
    const { gateway } = setup();
    // Parsa: three unread, one of them from October.
    plantOldUnread(PARSA, 1, 3, ["2026-10-01T08:00:00Z"]);
    const out = await unread(gateway, { since: "2026-12-04T00:00:00Z" });
    expect(out.chats.find((c) => c.name === "Parsa")?.unreadCount).toBe(2);
  });

  it("whatsapp_unread: a chat whose unread messages are all before since is left out", async () => {
    const { gateway } = setup();
    const out = await unread(gateway, { since: "2026-12-04T10:15:00Z" });
    expect(out.chats.map((c) => c.name)).toEqual(["Sales team"]);
    expect(out.chats[0]?.unreadCount).toBe(2);
  });

  it("whatsapp_unread: until leaves out messages sent at or after it", async () => {
    const { gateway } = setup();
    const out = await unread(gateway, { since: "2026-12-04T10:15:00Z", until: "2026-12-04T11:00:00Z" });
    expect(out.chats).toMatchObject([{ name: "Sales team", unreadCount: 1 }]);
  });

  it("whatsapp_unread: a caller that passes no window gets every unread chat, and the answer says no window was used", async () => {
    const { gateway } = setup("2026-12-06T10:30:00Z");
    const out = await unread(gateway, {});
    expect(out.since).toBeNull();
    expect(out.until).toBeNull();
    expect(out.chats.map((c) => c.name).sort()).toEqual(["Parsa", "Sales team"]);
  });

  it("whatsapp_unread: the answer carries the window it used, so 'no unread messages' says what it covers", async () => {
    const { gateway } = setup();
    const out = await unread(gateway, { since: "2026-12-05T08:00:00Z", until: "2026-12-05T09:00:00Z" });
    expect(out).toEqual({ since: "2026-12-05T08:00:00Z", until: "2026-12-05T09:00:00Z", chats: [] });
  });

  it("whatsapp tools: a window with since after until is refused, not answered with an empty list", async () => {
    const { gateway } = setup();
    const reversed = { since: "2026-12-05T00:00:00Z", until: "2026-12-04T00:00:00Z" };
    for (const [tool, input] of [
      ["whatsapp_unread", reversed],
      ["whatsapp_chat", { chat: "Parsa", ...reversed }],
      ["whatsapp_search", { person: "Parsa", ...reversed }],
    ] as const) {
      expect(await gateway.call(tool, input, fakeContext()), tool).toMatchObject({ ok: false, error: { code: "invalid_input" } });
    }
  });

  it("whatsapp_unread: refuses a since that is not an ISO timestamp", async () => {
    const { gateway } = setup();
    const result = await gateway.call("whatsapp_unread", { since: "today" }, fakeContext());
    expect(result).toMatchObject({ ok: false, error: { code: "invalid_input" } });
  });
});

describe("whatsapp_chat and whatsapp_draft: time window and clarification", () => {
  it("whatsapp_chat: reads only the messages between since and until", async () => {
    const { gateway } = setup();
    const result = await gateway.call("whatsapp_chat", { chat: "Parsa", since: "2026-12-04T09:59:00Z", until: "2026-12-05T00:00:00Z" }, fakeContext());
    if (!result.ok || result.kind !== "read") throw new Error("expected a read");
    expect((result.output as { messages: Array<{ text: string }> }).messages.map((m) => m.text)).toEqual(["The address is 12 Rose Street"]);
  });

  it("whatsapp_draft: is marked as replying to an existing chat, so the brain can stop it when the chat is unclear", () => {
    const { pkg } = setup();
    const draft = pkg.tools.find((t) => t.name === "whatsapp_draft");
    expect(draft?.kind === "draft" && draft.changesExisting).toBe(true);
  });
});
