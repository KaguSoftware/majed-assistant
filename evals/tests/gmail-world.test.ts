import { describe, expect, it } from "vitest";
import { createGmailPackage } from "../../packages/tools-gmail/src/index.ts";
import { gmailReplay, matchesQuery, plantThread, type FrozenMail } from "../src/world/gmail-world.ts";

const NOW = new Date("2026-12-07T05:00:00Z");
const thread = (id: string, from: string, subject: string, body: string, at: string, unread = true) =>
  plantThread({ id, messages: [{ from, to: "majed@example.com", subject, body, at, unread }] });
const mail: FrozenMail = {
  personal: { profile: "majed@personal.example", threads: [
    thread("t1", "Parsa <parsa@example.com>", "Proposal review", "Please review the proposal", "2026-12-05T10:00:00Z"),
    thread("t2", "News <news@example.com>", "Weekly digest", "Top stories", "2026-12-06T10:00:00Z", false),
    thread("t3", "Old <old@example.com>", "Old invoice", "Invoice from long ago", "2026-10-01T10:00:00Z", false),
  ] },
  bau: { profile: "majed@bau.example", threads: [] },
  kagu: { profile: "majed@kagu.example", threads: [] },
};

describe("gmail replay", () => {
  it("gmail replay: is:unread, from:, newer_than and plain words filter threads like Gmail", () => {
    const t = mail.personal.threads;
    expect(t.filter((x) => matchesQuery(x, "is:unread", NOW.getTime())).map((x) => x.id)).toEqual(["t1"]);
    expect(t.filter((x) => matchesQuery(x, "from:parsa", NOW.getTime())).map((x) => x.id)).toEqual(["t1"]);
    expect(t.filter((x) => matchesQuery(x, "in:inbox newer_than:30d", NOW.getTime())).map((x) => x.id)).toEqual(["t1", "t2"]);
    expect(t.filter((x) => matchesQuery(x, "invoice", NOW.getTime())).map((x) => x.id)).toEqual(["t3"]);
    expect(t.filter((x) => matchesQuery(x, "-from:parsa newer_than:30d", NOW.getTime())).map((x) => x.id)).toEqual(["t2"]);
  });

  it("gmail replay: after: and before: in Unix seconds keep only threads with mail inside the window", () => {
    const t = mail.personal.threads;
    const at = (iso: string) => Math.floor(Date.parse(iso) / 1000);
    expect(t.filter((x) => matchesQuery(x, `after:${at("2026-12-06T00:00:00Z")}`, NOW.getTime())).map((x) => x.id)).toEqual(["t2"]);
    expect(t.filter((x) => matchesQuery(x, `in:inbox before:${at("2026-12-06T00:00:00Z")}`, NOW.getTime())).map((x) => x.id)).toEqual(["t1", "t3"]);
  });

  it("gmail replay: the real gmail tools search and read the frozen threads", async () => {
    const replay = gmailReplay(mail, NOW);
    const pkg = createGmailPackage(replay.host());
    const ctx = { caller: { userId: "u", role: "owner" }, conversationId: "c", turnId: "t", model: "qwen", signal: new AbortController().signal } as any;
    const search = pkg.tools.find((x) => x.name === "gmail_search_mail")!;
    const found: any = await (search as any).run({ query: "is:unread newer_than:2d", account: "personal" }, ctx);
    expect(JSON.stringify(found)).toContain("Proposal review");
    expect(JSON.stringify(found)).not.toContain("Weekly digest");
  });
});
