/**
 * Fills evals/ground-truth.local.json from the frozen world. Safe to re-run.
 *
 *  - A value I wrote into the file myself (no status) is never touched.
 *  - Values computed from invented data (WhatsApp, the planted calendar week and notes) are written as confirmed,
 *    because nothing real is behind them.
 *  - Values computed from a snapshot of my real accounts are written as "draft", with the source named, for me to confirm.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EVALS_DIR, groundTruthKeys, loadCases, loadGroundTruth, loadSuite } from "./load.ts";
import { calendarGroundTruth, plantedEvents } from "./world/calendar-world.ts";
import { githubGroundTruth, loadGithubSnapshot } from "./world/github-world.ts";
import { kaguosGroundTruth, loadKaguosSnapshot } from "./world/kaguos-world.ts";
import { mailGroundTruth, mailOverlay } from "./world/mail-plants.ts";
import type { FrozenMail, RawThread } from "./world/gmail-world.ts";
import { plantedNotesGroundTruth } from "./world/notes-world.ts";
import { whatsappGroundTruth } from "./world/whatsapp-world.ts";

const file = join(EVALS_DIR, "ground-truth.local.json");
const snapshot = join(EVALS_DIR, "local", "snapshot");
const keys = groundTruthKeys(loadCases());
const current = existsSync(file) ? loadGroundTruth(file) : {};
void loadSuite;

const proposals: Array<{ key: string; value: unknown; status: "draft" | "confirmed"; source: string }> = [];
const add = (values: Record<string, unknown>, status: "draft" | "confirmed", source: string) => {
  for (const [key, value] of Object.entries(values)) proposals.push({ key, value, status, source });
};

add(whatsappGroundTruth(), "confirmed", "invented WhatsApp fixture (evals/src/world/whatsapp-world.ts)");
add(plantedNotesGroundTruth(), "confirmed", "invented notes (evals/src/world/notes-world.ts)");
const real = JSON.parse(readFileSync(join(snapshot, "calendar.json"), "utf8")).events;
add(calendarGroundTruth([...real, ...plantedEvents()]), "confirmed", "frozen week: one real all-day event plus planted events (evals/src/world/calendar-world.ts)");
if (existsSync(join(snapshot, "github.json"))) {
  add(githubGroundTruth(loadGithubSnapshot(snapshot)), "draft", "GitHub snapshot evals/local/snapshot/github.json, taken from KaguSoftware");
}

if (existsSync(join(snapshot, "kaguos.json"))) {
  // The pinned clock is written in Istanbul time, so its date part is the eval's "today".
  const today = loadSuite().asOf.slice(0, 10);
  const github = existsSync(join(snapshot, "github.json")) ? loadGithubSnapshot(snapshot) : undefined;
  add(kaguosGroundTruth(loadKaguosSnapshot(snapshot), github, today), "draft", "Kagu OS snapshot evals/local/snapshot/kaguos.json (plus github.json for Sabrina), computed from the raw tables");
}

add(mailGroundTruth(), "confirmed", "invented mail threads (evals/src/world/mail-plants.ts)");
if (["personal", "bau", "kagu"].every((a) => existsSync(join(snapshot, `gmail-${a}.json`)))) {
  const mail = Object.fromEntries(["personal", "bau", "kagu"].map((a) => [a, JSON.parse(readFileSync(join(snapshot, `gmail-${a}.json`), "utf8"))])) as FrozenMail;
  const shaped = mailOverlay("mail-01", mail);
  const hdr = (t: RawThread, name: string) => t.messages.at(-1)!.payload.headers.find((h) => h.name.toLowerCase() === name)?.value ?? "";
  const lines = Object.values(shaped).flatMap((box) =>
    box.threads
      .filter((t) => t.messages.some((m) => m.labelIds?.includes("UNREAD")))
      .map((t) => `${t.id} | ${hdr(t, "from")} | ${hdr(t, "subject")} | ${(t.messages.at(-1)!.snippet ?? "").slice(0, 90)}`),
  );
  add({ "mail.unread.thread_list": lines.join("\n") }, "draft", "frozen unread set: the 5 newest real unread threads plus the planted client threads (evals/local/snapshot/gmail-*.json)");
}

const out: Record<string, { describe: string; value: unknown; status?: "draft" | "confirmed" | undefined; source?: string | undefined }> = {};
for (const [key, { describe }] of keys) {
  const existing = current[key];
  out[key] = existing ? { ...existing } : { describe, value: null };
  out[key]!.describe = describe;
}
let written = 0;
for (const p of proposals) {
  const entry = out[p.key];
  if (!entry) continue; // not a key any case uses
  const mine = entry.value != null && entry.value !== "" && entry.status === undefined; // written by me, the user
  if (mine) continue;
  entry.value = p.value;
  entry.status = p.status;
  entry.source = p.source;
  written++;
}
writeFileSync(file, JSON.stringify(out, null, 2));
const open = Object.entries(out).filter(([, v]) => v.value == null || v.value === "");
console.log(`wrote ${written} values; ${open.length} keys still empty:`);
for (const [key] of open) console.log(`  ${key} (${keys.get(key)!.cases.join(", ")})`);
