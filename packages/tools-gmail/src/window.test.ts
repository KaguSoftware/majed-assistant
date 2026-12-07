import { InMemoryDraftStore, ToolGateway } from "@assistant/mcp-server";
import { fakeContext } from "@assistant/mcp-server/testing";
import { describe, expect, it } from "vitest";
import { fakeGoogle, INBOX } from "./fake-gmail.js";
import { createGmailPackage, withWindow } from "./index.js";

function setup() {
  const google = fakeGoogle({ personal: INBOX });
  const pkg = createGmailPackage(google.host());
  return { google, pkg, gateway: new ToolGateway({ packages: [pkg], store: new InMemoryDraftStore() }) };
}

describe("gmail: time window", () => {
  it("withWindow: since and until become Gmail's after: and before: in Unix seconds", () => {
    expect(withWindow("from:parsa", "2026-12-06T21:00:00.000Z", "2026-12-07T21:00:00.000Z")).toBe("from:parsa after:1796590800 before:1796677200");
    expect(withWindow(" in:inbox ", undefined, undefined)).toBe("in:inbox");
  });

  it("search_mail: the window reaches Gmail's search, so the model never writes dates into the query", async () => {
    const { gateway, google } = setup();
    await gateway.call("gmail_search_mail", { query: "invoice", account: "personal", since: "2026-12-06T21:00:00.000Z" }, fakeContext());
    const searches = google.requests.filter((r) => r.url.pathname.endsWith("/threads")).map((r) => r.url.searchParams.get("q"));
    expect(searches).toEqual(["invoice after:1796590800"]);
  });

  it("search_mail: with only a window and no query it searches the inbox", async () => {
    const { gateway, google } = setup();
    await gateway.call("gmail_search_mail", { account: "personal", since: "2026-12-06T21:00:00.000Z" }, fakeContext());
    const searches = google.requests.filter((r) => r.url.pathname.endsWith("/threads")).map((r) => r.url.searchParams.get("q"));
    expect(searches).toEqual(["in:inbox after:1796590800"]);
  });

  it("search_mail: a reversed window is refused with invalid_input and never reaches Gmail", async () => {
    const { gateway, google } = setup();
    const result = await gateway.call("gmail_search_mail", { since: "2026-12-07T00:00:00Z", until: "2026-12-06T00:00:00Z" }, fakeContext());
    expect(result).toMatchObject({ ok: false, error: { code: "invalid_input" } });
    expect(google.requests.filter((r) => r.url.pathname.endsWith("/threads"))).toEqual([]);
  });

  it("gmail_draft_reply: is marked as replying to an existing thread", () => {
    const { pkg } = setup();
    const draft = pkg.tools.find((t) => t.name === "gmail_draft_reply");
    expect(draft?.kind === "draft" && draft.changesExisting).toBe(true);
  });

  it("gmail: names the mail accounts for the context packet, without any mail text", async () => {
    const { pkg } = setup();
    expect(await pkg.contextLines?.()).toEqual(["Mail accounts (Gmail): personal, bau, kagu"]);
  });
});
