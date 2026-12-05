import { InMemoryDraftStore, ToolGateway, type ToolPackage } from "@assistant/mcp-server";
import { fakeContext, fakeHost, OTHER_ADMIN } from "@assistant/mcp-server/testing";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createWhatsAppPackage } from "./index.js";
import { PRIORITY_FILE } from "./priority.js";
import { openWhatsAppReader } from "./reader.js";
import { createFixtureDb, type FixtureDb } from "./testing/fixture-db.js";

let fixture: FixtureDb;
afterEach(() => fixture?.close());

function setup(options: { running?: boolean; db?: string } = {}) {
  fixture = createFixtureDb();
  const dataDir = mkdtempSync(join(tmpdir(), "wa-data-"));
  writeFileSync(join(dataDir, PRIORITY_FILE), JSON.stringify({ contacts: [{ name: "Leyla", phone: "905551110002" }] }));
  const pkg: ToolPackage = createWhatsAppPackage(fakeHost({ dataDir, envVars: { WHATSAPP_DB_PATH: options.db ?? fixture.path } }), {
    openReader: () => openWhatsAppReader(options.db ?? fixture.path),
    isAppRunning: async () => options.running ?? true,
    push: undefined,
  });
  const store = new InMemoryDraftStore();
  return { pkg, gateway: new ToolGateway({ packages: [pkg], store }), dataDir };
}
const call = (g: ToolGateway, tool: string, input: unknown) => g.call(tool, input, fakeContext());

describe("whatsapp tools", () => {
  it("whatsapp_unread: lists unread chats from fixture db with priority contacts first", async () => {
    const { gateway } = setup();
    const result = await call(gateway, "whatsapp_unread", {});
    expect(result).toMatchObject({ ok: true, privacy: "private", untrusted: true });
    const names = (result as { output: { chats: { name: string; priority: boolean }[] } }).output.chats.map((c) => c.name);
    expect(names).toEqual(["Sales team", "Parsa"]);
  });

  it("whatsapp_unread: puts a priority contact's chat before newer chats", async () => {
    const { gateway } = setup();
    fixture.addMessage({ chat: "905551110002@s.whatsapp.net", text: "hi", at: "2026-12-01T00:00:00Z" });
    // Mark Leyla's chat unread in the fixture by writing through a separate connection.
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(fixture.path);
    db.exec("UPDATE ZWACHATSESSION SET ZUNREADCOUNT = 1, ZLASTMESSAGEDATE = 1 WHERE ZCONTACTJID LIKE '9055511100%02@%'");
    db.close();
    const result = await call(gateway, "whatsapp_unread", {});
    const chats = (result as { output: { chats: { name: string; priority: boolean }[] } }).output.chats;
    expect(chats[0]).toMatchObject({ name: "Leyla", priority: true });
  });

  it("whatsapp_chat: returns messages oldest first for a chat found by name", async () => {
    const { gateway } = setup();
    const result = await call(gateway, "whatsapp_chat", { chat: "parsa" });
    const out = (result as { output: { chat: { name: string }; messages: { text: string }[] } }).output;
    expect(out.chat.name).toBe("Parsa");
    expect(out.messages.map((m) => m.text)).toEqual(["Can you send the invoice?", "The address is 12 Rose Street"]);
  });

  it("whatsapp_chat: lists candidates instead of guessing when a name matches several chats", async () => {
    const { gateway } = setup();
    const result = await call(gateway, "whatsapp_chat", { chat: "a" });
    const out = (result as { output: { chat: unknown; candidates: unknown[]; messages: unknown[] } }).output;
    expect(out.chat).toBeNull();
    expect(out.candidates.length).toBeGreaterThan(1);
    expect(out.messages).toEqual([]);
  });

  it("whatsapp_search: finds the address Parsa sent", async () => {
    const { gateway } = setup();
    const result = await call(gateway, "whatsapp_search", { text: "address", person: "Parsa" });
    expect((result as { output: { messages: { text: string }[] } }).output.messages.map((m) => m.text)).toEqual(["The address is 12 Rose Street"]);
  });

  it("whatsapp_search: refuses a search with nothing to search for", async () => {
    const { gateway } = setup();
    expect(await call(gateway, "whatsapp_search", {})).toMatchObject({ ok: false, error: { code: "invalid_input" } });
  });

  it("whatsapp tools: another Kagu OS admin cannot use any of them", async () => {
    const { gateway, pkg } = setup();
    for (const tool of pkg.tools) {
      const result = await gateway.call(tool.name, { chat: "Parsa", text: "x", limit: 1 }, fakeContext({ caller: OTHER_ADMIN }));
      expect(result, tool.name).toMatchObject({ ok: false, error: { code: "forbidden" } });
    }
  });

  it("whatsapp_draft: returns a pending draft with an Open in WhatsApp link that pre-fills the chat", async () => {
    const { gateway } = setup();
    const result = await call(gateway, "whatsapp_draft", { chat: "Parsa", text: "Sending it now & thanks" });
    expect(result).toMatchObject({ ok: true, kind: "draft", draft: { status: "pending", privacy: "private" } });
    if (!result.ok || result.kind !== "draft") throw new Error("expected a draft");
    const link = result.draft.preview.fields?.find((f) => f.label === "Open in WhatsApp")?.value;
    expect(link).toBe("https://wa.me/905551110001?text=Sending%20it%20now%20%26%20thanks");
  });

  it("whatsapp_draft: a group draft says it can't be pre-filled and gives the text to paste", async () => {
    const { gateway } = setup();
    const result = await call(gateway, "whatsapp_draft", { chat: "Sales team", text: "On it" });
    if (!result.ok || result.kind !== "draft") throw new Error("expected a draft");
    expect(result.draft.preview.body).toBe("On it");
    expect(result.draft.preview.fields?.map((f) => f.value).join(" ")).toMatch(/Group chats can't be pre-filled/);
  });

  it("whatsapp_draft: asks which chat when the name is ambiguous, and drafts nothing", async () => {
    const { gateway } = setup();
    const result = await call(gateway, "whatsapp_draft", { chat: "a", text: "hi" });
    expect(result).toMatchObject({ ok: false, error: { code: "tool_failed" } });
    expect(JSON.stringify(result)).toMatch(/Several chats match/);
  });

  it("whatsapp_draft: the longest allowed text still fits the approval card's link field", async () => {
    const { gateway } = setup();
    const result = await call(gateway, "whatsapp_draft", { chat: "Parsa", text: "&".repeat(600) });
    expect(result).toMatchObject({ ok: true, kind: "draft" });
  });
});

describe("whatsapp doctor", () => {
  const run = async (pkg: ToolPackage, name: string) => pkg.doctor?.find((d) => d.name === name)?.run();

  it("whatsapp doctor: all lines ok with the fixture db, app running and a priority list", async () => {
    const { pkg } = setup();
    expect((await run(pkg, "whatsapp desktop"))?.status).toBe("ok");
    expect((await run(pkg, "whatsapp database"))?.status).toBe("ok");
    expect(await run(pkg, "whatsapp priority list")).toMatchObject({ status: "ok", detail: "1 priority contacts" });
  });

  it("whatsapp doctor: says WhatsApp desktop is closed", async () => {
    const { pkg } = setup({ running: false });
    expect(await run(pkg, "whatsapp desktop")).toMatchObject({ status: "fail", detail: "WhatsApp desktop is closed" });
  });

  it("whatsapp doctor: fails with a fix when the database file is missing", async () => {
    const { pkg } = setup({ db: join(tmpdir(), "does-not-exist.sqlite") });
    expect(await run(pkg, "whatsapp database")).toMatchObject({ status: "fail", detail: "ChatStorage.sqlite not found" });
  });

  it("whatsapp doctor: warns that nothing will push when the priority list is empty", async () => {
    const { pkg, dataDir } = setup();
    writeFileSync(join(dataDir, PRIORITY_FILE), JSON.stringify({ contacts: [] }));
    expect(await run(pkg, "whatsapp priority list")).toMatchObject({ status: "fail" });
  });

  it("whatsapp doctor: watcher line is skipped when push is not configured", async () => {
    const { pkg } = setup();
    expect((await run(pkg, "whatsapp watcher"))?.status).toBe("skip");
  });
});
