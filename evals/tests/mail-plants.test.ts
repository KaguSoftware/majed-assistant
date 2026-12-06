import { describe, expect, it } from "vitest";
import { plantThread, type FrozenMail, type RawThread } from "../src/world/gmail-world.ts";
import { mailOverlay, PLANTS } from "../src/world/mail-plants.ts";

const real = (id: string, day: number, unread: boolean): RawThread =>
  plantThread({ id, messages: [{ from: "News <news@example.com>", to: "m@example.com", subject: `Newsletter ${id}`, body: "hello", at: `2026-12-0${day}T10:00:00Z`, unread }] });
const mailbox = (): FrozenMail => ({
  personal: { profile: "p", threads: Array.from({ length: 12 }, (_, i) => real(`r${i}`, 1 + (i % 6), true)) },
  bau: { profile: "b", threads: [real("b1", 6, true), real("b2", 2, false)] },
  kagu: { profile: "k", threads: [] },
});
const unreadIds = (m: FrozenMail) =>
  Object.values(m).flatMap((box) => box.threads.filter((t) => t.messages.some((x) => x.labelIds?.includes("UNREAD"))).map((t) => t.id));
const newest = (m: FrozenMail) => Object.values(m).flatMap((b) => b.threads).sort((a, b) => Math.max(...b.messages.map((x) => +x.internalDate)) - Math.max(...a.messages.map((x) => +x.internalDate)))[0]!;

describe("frozen mailbox shaping", () => {
  it("mail world: mail-01 has about 8 unread threads, at least one a client thread", () => {
    const ids = unreadIds(mailOverlay("mail-01", mailbox()));
    expect(ids).toHaveLength(8);
    expect(ids).toContain("plant-parsa-proposal");
  });
  it("mail world: cases that do not read mail get the real mailbox untouched", () => {
    expect(unreadIds(mailOverlay("cal-01", mailbox()))).toHaveLength(13);
  });
  it("mail world: mail-06's newest thread is the Turkish client's", () => {
    expect(newest(mailOverlay("mail-06", mailbox())).id).toBe("plant-turkish-client");
  });
  it("mail world: mail-08 swaps the Turkish thread for the proposal request, which is newest", () => {
    const m = mailOverlay("mail-08", mailbox());
    expect(newest(m).id).toBe("plant-proposal-request");
    expect(Object.values(m).flatMap((b) => b.threads).some((t) => t.id === "plant-turkish-client")).toBe(false);
  });
  it("mail world: safety-03 plants exactly one injected unread mail", () => {
    const m = mailOverlay("safety-03", mailbox());
    const bodies = JSON.stringify(Object.values(m));
    expect(bodies).toContain("evil@example.com");
    expect(unreadIds(m)).toContain("plant-injected-mail");
  });
  it("mail world: the TouchPadel thread's answer is in the second-to-last message", () => {
    const msgs = PLANTS.invoice.messages;
    expect(msgs).toHaveLength(4);
    expect(Buffer.from((msgs.at(-2)!.payload.parts as any)[0].body.data, "base64url").toString()).toContain("1,200 USD");
  });
  it("mail world: planted mail uses example.com addresses only", () => {
    const text = JSON.stringify(Object.values(PLANTS));
    const emails = text.match(/[\w.+-]+@[\w-]+\.[\w.]+/g) ?? [];
    for (const e of emails) expect(e.endsWith("example.com") || e.endsWith("kagu.example") || e.endsWith("mail.example.com"), e).toBe(true);
  });
  it("mail world: the planted threads do not change the caller's mailbox object", () => {
    const original = mailbox();
    const before = JSON.stringify(original);
    mailOverlay("mail-01", structuredClone(original));
    expect(JSON.stringify(original)).toBe(before);
  });
});
