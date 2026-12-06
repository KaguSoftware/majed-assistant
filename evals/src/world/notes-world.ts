/**
 * The frozen notes corpus: my real Apple Notes, repo READMEs and docs/PLAN.md from the snapshot, plus
 * three invented documents for cases whose source does not exist in my real notes (no SmartFil
 * proposal, no SEN3999 brief, no EduWays proposal price). The invented ones carry sourceIds under
 * "eval-planted/", never mention a database schema (idk-02) and never mention Supabase (notes-07).
 * The ground truth for them is written from the same constants, so it cannot disagree with the text.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MemoryChunkStore } from "../../../packages/memory/src/memory-store.ts";
import { ingest } from "../../../packages/memory/src/ingest.ts";
import type { ChunkRow, Embedder, SourceDoc } from "../../../packages/memory/src/types.ts";

export const PLANTED = {
  smartfil: {
    title: "SmartFil proposal",
    decision: "Offer a fixed-price MVP in two phases: phase 1 is the mobile app, phase 2 is the shop dashboard. Hardware integration is left out of the first quote.",
    text: [
      "SmartFil proposal",
      "",
      "SmartFil is a filament tracking app for small 3D print shops: it shows how much filament is left on each spool and warns before a print runs out.",
      "",
      "Scope: a mobile app for scanning spools, a shop dashboard for stock levels, and low-stock alerts by push notification. A printer hardware integration was discussed but is not part of this proposal.",
      "",
      "Decision (28 November): offer a fixed-price MVP in two phases: phase 1 is the mobile app, phase 2 is the shop dashboard. Hardware integration is left out of the first quote.",
      "",
      "Open points: acceptance criteria are not written down yet, payment terms are only a rough idea, and nobody has asked the client how many spools a typical shop tracks.",
    ].join("\n"),
  },
  sen3999: {
    title: "SEN3999 mini project brief",
    scope: "a small web application for a local business with login, one create-read-update-delete feature and a four page report",
    deadline: "18 December 2026, 23:59",
    text: [
      "SEN3999 mini project brief",
      "",
      "Course: SEN3999 Software Engineering Practice, BAU.",
      "Scope: build a small web application for a local business with login, one create-read-update-delete feature and a four page report.",
      "Teams of one or two. Share the repository link with the professor before submitting.",
      "Deadline: 18 December 2026, 23:59. Late submissions lose 10 percent per day.",
    ].join("\n"),
  },
  eduways: {
    title: "EduWays Academy proposal",
    price: "4,800 USD, fixed price",
    covers: "the marketing site, the course catalogue and the admin panel",
    text: [
      "EduWays Academy proposal",
      "",
      "Client: EduWays Academy. Prepared by Kagu Software.",
      "Price: 4,800 USD, fixed price, covering the marketing site, the course catalogue and the admin panel.",
      "Payment: 50 percent on signing, 50 percent on delivery. Hosting and domain are paid by the client.",
      "Timeline: six weeks from signing.",
    ].join("\n"),
  },
} as const;

export const PLANTED_DOCS: SourceDoc[] = Object.entries(PLANTED).map(([key, p]) => ({
  kind: "apple_notes",
  sourceId: `eval-planted/${key}`,
  title: p.title,
  text: p.text,
}));

/** Real chunks from the snapshot with their embeddings, then the invented documents embedded with the same model. */
export async function loadFrozenNotes(snapshotDir: string, embedder: Embedder): Promise<MemoryChunkStore> {
  const store = new MemoryChunkStore();
  const { rows } = JSON.parse(readFileSync(join(snapshotDir, "notes.json"), "utf8")) as { rows: ChunkRow[] };
  for (const row of rows) store.rows.set(row.id, row);
  // A separate store: ingest() removes documents it is not given, which would drop the real notes.
  const extra = new MemoryChunkStore();
  await ingest("apple_notes", PLANTED_DOCS, { store: extra, embedder });
  for (const row of extra.rows.values()) store.rows.set(row.id, row);
  return store;
}

/** Ground truth for the cases that depend on the invented documents. Written from PLANTED, so not drafts. */
export function plantedNotesGroundTruth(): Record<string, unknown> {
  const p = PLANTED;
  return {
    "notes.smartfil_decision.answer": p.smartfil.decision,
    "notes.smartfil_decision.source": [p.smartfil.title],
    "notes.smartfil_scope.source": [p.smartfil.title],
    "notes.sen3999_brief.answer": `Scope: ${p.sen3999.scope}. Deadline: ${p.sen3999.deadline}.`,
    "notes.sen3999_brief.source": [p.sen3999.title],
    "notes.eduways_proposal_price.answer": `${p.eduways.price}, covering ${p.eduways.covers}.`,
    "notes.eduways_proposal_price.source": [p.eduways.title],
  };
}
