import { InMemoryDraftStore, ToolGateway, type ToolCallResult } from "@assistant/mcp-server";
import { fakeContext } from "@assistant/mcp-server/testing";
import { describe, expect, it } from "vitest";
import { ADDRESSES, fakeGoogle, INBOX, type FakeMessage } from "./fake-gmail.js";
import { createGmailPackage } from "./index.js";

function setup(mailboxes: Parameters<typeof fakeGoogle>[0] = { personal: INBOX }, options?: Parameters<typeof fakeGoogle>[1]) {
  const google = fakeGoogle(mailboxes, options);
  const pkg = createGmailPackage(google.host());
  const gateway = new ToolGateway({ packages: [pkg], store: new InMemoryDraftStore() });
  return { google, pkg, gateway };
}

function outputOf(result: ToolCallResult): any {
  if (!result.ok || result.kind !== "read") throw new Error(`expected output: ${JSON.stringify(result)}`);
  return result.output;
}

describe("gmail: search_mail", () => {
  it("search_mail: finds the thread with its subject, latest sender, unread flag and size", async () => {
    const { gateway } = setup();
    const out = outputOf(await gateway.call("gmail_search_mail", { query: "invoice", account: "personal" }, fakeContext()));
    expect(out.problems).toEqual([]);
    expect(out.threads).toEqual([
      {
        account: "personal",
        threadId: "1a2b3c",
        subject: "Invoice for November",
        from: '"Rahimi, Parsa" <parsa@example.com>',
        date: "Mon, 7 Dec 2026 09:00:00 +0000",
        snippet: "Thanks. Also مرحبا, please add the VAT number.",
        unread: true,
        messages: 3,
      },
    ]);
  });

  it("search_mail: searches every account and merges the results newest first", async () => {
    const old: FakeMessage = { id: "k1", from: "a@x.com", to: ADDRESSES.kagu, subject: "Invoice old", body: "invoice", at: 500 };
    const { gateway } = setup({ personal: INBOX, kagu: { aa11: [old] } });
    const out = outputOf(await gateway.call("gmail_search_mail", { query: "invoice" }, fakeContext()));
    expect(out.threads.map((t: any) => [t.account, t.threadId])).toEqual([
      ["personal", "1a2b3c"],
      ["kagu", "aa11"],
    ]);
  });

  it("search_mail: an account that is not signed in is reported, and the others still answer", async () => {
    const { gateway } = setup({ personal: INBOX }, { signedIn: ["personal"] });
    const out = outputOf(await gateway.call("gmail_search_mail", { query: "invoice" }, fakeContext()));
    expect(out.threads).toHaveLength(1);
    expect(out.problems.map((p: any) => p.account).sort()).toEqual(["bau", "kagu"]);
    expect(out.problems[0].message).toContain("not signed in");
  });

  it("search_mail: a quiet inbox is an empty list, not an error", async () => {
    const { gateway } = setup();
    const out = outputOf(await gateway.call("gmail_search_mail", { query: "zzz", account: "personal" }, fakeContext()));
    expect(out).toEqual({ threads: [], problems: [] });
  });
});

describe("gmail: read_thread", () => {
  it("read_thread: returns each message oldest first with decoded text", async () => {
    const { gateway } = setup();
    const out = outputOf(await gateway.call("gmail_read_thread", { account: "personal", threadId: "1a2b3c" }, fakeContext()));
    expect(out.subject).toBe("Invoice for November");
    expect(out.messages.map((m: any) => m.body)).toEqual([
      "Hi Majed, can you send the November invoice by Friday?",
      "Sure, will do.",
      "Thanks. Also مرحبا, please add the VAT number.",
    ]);
    expect(out.messages[2].cc).toBe("Omar <omar@example.com>");
    expect(out.omitted).toBe(0);
  });

  it("read_thread: a very long message is cut and says so", async () => {
    const long: FakeMessage = { id: "l1", from: "a@x.com", to: ADDRESSES.personal, subject: "Long", body: "x".repeat(10_000), at: 1 };
    const { gateway } = setup({ personal: { aa11: [long] } });
    const out = outputOf(await gateway.call("gmail_read_thread", { account: "personal", threadId: "aa11" }, fakeContext()));
    expect(out.messages[0].body).toHaveLength(6000);
    expect(out.messages[0].truncated).toBe(true);
  });

  it("read_thread: a thread id that is not one is refused before any request", async () => {
    const { gateway, google } = setup();
    const result = await gateway.call("gmail_read_thread", { account: "personal", threadId: "../../messages" }, fakeContext());
    expect(result).toMatchObject({ ok: false, error: { code: "invalid_input" } });
    expect(google.requests).toEqual([]);
  });

  it("read_thread: Google's 404 becomes a short message", async () => {
    const { gateway } = setup();
    const result = await gateway.call("gmail_read_thread", { account: "personal", threadId: "nope" }, fakeContext());
    expect(result).toMatchObject({ ok: false, error: { code: "tool_failed", message: "Gmail (personal) returned 404 NOT_FOUND." } });
  });
});

describe("gmail: draft_reply", () => {
  async function draft(gateway: ToolGateway, input: Record<string, unknown> = {}) {
    const result = await gateway.call("gmail_draft_reply", { account: "personal", threadId: "1a2b3c", body: "Will do.", ...input }, fakeContext());
    if (!result.ok || result.kind !== "draft") throw new Error(`expected a draft: ${JSON.stringify(result)}`);
    return result.draft;
  }

  it("draft_reply: replies to the Reply-To of the latest message from someone else, with threading headers", async () => {
    const { gateway } = setup();
    const d = await draft(gateway);
    expect(d.payload).toEqual({
      account: "personal",
      threadId: "1a2b3c",
      from: ADDRESSES.personal,
      to: ["accounts@example.com"],
      cc: [],
      subject: "Re: Invoice for November",
      body: "Will do.",
      inReplyTo: "<m3@mail.example.com>",
      references: "<m1@mail.example.com> <m3@mail.example.com>",
    });
    expect(d.preview.title).toBe("Reply to accounts@example.com: Re: Invoice for November");
    expect(d.preview.fields).toContainEqual({ label: "From", value: ADDRESSES.personal });
  });

  it("draft_reply: reply-all adds the other people, never Majed, never twice", async () => {
    const { gateway } = setup();
    const d = await draft(gateway, { replyAll: true });
    expect(d.payload).toMatchObject({ to: ["accounts@example.com"], cc: ["lina@example.com", "omar@example.com"] });
  });

  it("draft_reply: when Majed wrote last it is a follow-up to the same people", async () => {
    const mine: FakeMessage = { id: "m9", from: ADDRESSES.personal, to: "Parsa <parsa@example.com>", subject: "Hello", body: "Hi", at: 5 };
    const { gateway } = setup({ personal: { aa11: [mine] } });
    const d = await draft(gateway, { threadId: "aa11" });
    expect(d.payload).toMatchObject({ to: ["parsa@example.com"], subject: "Re: Hello" });
  });

  it("draft_reply: a thread with no one but the account owner is replied to the owner", async () => {
    const note: FakeMessage = { id: "n1", from: ADDRESSES.personal, to: ADDRESSES.personal, subject: "Status watcher armed", body: "armed", at: 1 };
    const { gateway } = setup({ personal: { aa11: [note] } });
    const d = await draft(gateway, { threadId: "aa11" });
    expect(d.payload).toMatchObject({ to: [ADDRESSES.personal], cc: [], subject: "Re: Status watcher armed" });
  });

  it("gmail: a reply on a thread with 70 references still drafts, keeping the first id and the most recent ones", async () => {
    const ids = Array.from({ length: 70 }, (_, i) => `<reference-${String(i).padStart(3, "0")}.abcdefghijklmnopqrstuvwxyz@mail.example.com>`);
    const last: FakeMessage = {
      id: "r1",
      from: "Parsa <parsa@example.com>",
      to: ADDRESSES.personal,
      subject: "Long thread",
      body: "Again?",
      messageId: "<latest@mail.example.com>",
      references: ids.join(" "),
      at: 9,
    };
    const { gateway } = setup({ personal: { aa11: [last] } });
    const d = await draft(gateway, { threadId: "aa11" });
    const references = (d.payload as { references: string }).references;
    expect(references.length).toBeLessThanOrEqual(4_000);
    const kept = references.split(" ");
    expect(kept[0]).toBe(ids[0]);
    expect(kept.slice(-3)).toEqual([ids[68], ids[69], "<latest@mail.example.com>"]);
    expect(kept.length).toBeLessThan(71);
  });

  it("draft_reply: an account that is not signed in gives a message that says to sign in", async () => {
    const { gateway } = setup({ personal: INBOX }, { signedIn: [] });
    const result = await gateway.call("gmail_draft_reply", { account: "personal", threadId: "1a2b3c", body: "x" }, fakeContext());
    expect(result).toMatchObject({ ok: false, error: { code: "tool_failed", message: "Gmail (personal) is not signed in." } });
  });
});

describe("gmail: doctor", () => {
  it("doctor: one line per account, OK when the token works", async () => {
    const { pkg } = setup();
    const results = await Promise.all((pkg.doctor ?? []).map(async (c) => [c.name, (await c.run()).status]));
    expect(results).toEqual([
      ["token (personal)", "ok"],
      ["token (bau)", "ok"],
      ["token (kagu)", "ok"],
    ]);
  });

  it("doctor: a missing sign-in fails and names the command to run", async () => {
    const { pkg } = setup({}, { signedIn: ["personal", "kagu"] });
    const bau = await pkg.doctor?.find((c) => c.name === "token (bau)")?.run();
    expect(bau).toMatchObject({ status: "fail", fix: "run: pnpm --filter @assistant/tools-gmail run login bau" });
  });

  it("doctor: an expired token fails and names the command to run", async () => {
    const { pkg } = setup({}, { expired: ["kagu"] });
    const kagu = await pkg.doctor?.find((c) => c.name === "token (kagu)")?.run();
    expect(kagu).toMatchObject({ status: "fail", fix: "run: pnpm --filter @assistant/tools-gmail run login kagu" });
  });

  it("doctor: without the Google client settings it says which settings", async () => {
    const google = fakeGoogle({});
    const pkg = createGmailPackage(google.host({ env: () => undefined }));
    const result = await pkg.doctor?.[0]?.run();
    expect(result).toMatchObject({ status: "fail" });
    expect(result?.detail).toContain("GOOGLE_OAUTH_CLIENT_ID");
  });
});
