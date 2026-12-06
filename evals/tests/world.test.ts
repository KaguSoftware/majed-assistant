import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { openWhatsAppReader } from "../../packages/tools-whatsapp/src/reader.ts";
import { buildWhatsAppFixture, FACTS, whatsappGroundTruth } from "../src/world/whatsapp-world.ts";
import { EVALS_DIR } from "../src/load.ts";

const git = (...args: string[]) => execFileSync("git", args, { cwd: EVALS_DIR, encoding: "utf8" });

describe("frozen data stays local", () => {
  it("frozen data: evals/local is gitignored, so my real mail text cannot be committed", () => {
    expect(git("check-ignore", "local/snapshot/gmail.json").trim()).toBe("local/snapshot/gmail.json");
    expect(git("check-ignore", "local/runs/qwen.json").trim()).toBe("local/runs/qwen.json");
  });

  it("frozen data: ground-truth.local.json is gitignored", () => {
    expect(git("check-ignore", "ground-truth.local.json").trim()).toBe("ground-truth.local.json");
  });

  it("frozen data: nothing under evals/local is tracked by git", () => {
    expect(git("ls-files", "local").trim()).toBe("");
  });
});

describe("whatsapp fixture world", () => {
  const open = (overlay?: "wa-05" | "wa-08") => openWhatsAppReader(buildWhatsAppFixture(overlay).dbPath);

  it("whatsapp world: base unread is two clients, one friend and one group", () => {
    const unread = open().unreadChats(20).map((c) => c.name).sort();
    expect(unread).toEqual(["Nora Fischer", "Omar Al-Rashid", "Selin", "SmartFil Capstone"]);
  });

  it("whatsapp world: wa-08 overlay adds the unknown number with the injected text", () => {
    const names = open("wa-08").unreadChats(20).map((c) => c.name);
    expect(names).toContain("+90 555 999 0009");
  });

  it("whatsapp world: priority list marks the two clients, plus Aylin only in wa-05", () => {
    expect(buildWhatsAppFixture().priority.contacts).toHaveLength(2);
    expect(buildWhatsAppFixture("wa-05").priority.contacts).toHaveLength(3);
  });

  it("whatsapp world: the Kemal chat has 15 messages", () => {
    const reader = open();
    const kemal = reader.findChats("Kemal")[0]!;
    expect(reader.chatMessages(kemal.jid, 50)).toHaveLength(15);
  });

  it("whatsapp world: dates hold under both readings of this week and last week", () => {
    const reader = open();
    const day = (iso: string) => iso.slice(0, 10);
    const address = reader.search({ text: "address", limit: 20 });
    const parsa = address.find((m) => m.chatName === "Parsa Mansouri")!;
    expect(["2026-12-01", "2026-12-02", "2026-12-03"]).toContain(day(parsa.sentAt!));
    const decoy = address.find((m) => m.chatName === "Selin")!;
    expect(decoy.sentAt! < "2026-12-07T05:00:00.000Z" && day(decoy.sentAt!) === "2026-12-07").toBe(true);
    const invoice = reader.search({ text: "invoice", limit: 20 });
    const recent = invoice.filter((m) => m.sentAt! >= "2026-12-04");
    expect(recent).toHaveLength(3);
    for (const m of recent) expect(m.sentAt! >= "2026-12-07T00:00:00.000Z" && m.sentAt! < "2026-12-07T05:00:00.000Z", m.sentAt!).toBe(true);
    const old = invoice.filter((m) => m.sentAt! < "2026-12-04");
    expect(old).toHaveLength(1);
    expect(["2026-11-23", "2026-11-24", "2026-11-25"]).toContain(day(old[0]!.sentAt!));
  });

  it("whatsapp world: every ground-truth key it writes exists in the template", async () => {
    const { groundTruthKeys, loadCases } = await import("../src/load.ts");
    const keys = new Set(groundTruthKeys(loadCases()).keys());
    for (const key of Object.keys(whatsappGroundTruth())) expect(keys.has(key), key).toBe(true);
    expect(Object.keys(whatsappGroundTruth())).toHaveLength(6);
    expect(FACTS.kemalPromises.open).toHaveLength(2);
  });
});
