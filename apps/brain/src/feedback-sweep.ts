/**
 * One-time sweep: finds the "note this as an issue" messages I sent before the brain caught them, and saves
 * each one as feedback on the answer before it. Safe to re-run: a note already saved for that answer is skipped.
 *
 *   pnpm --filter brain feedback:sweep            saves them
 *   pnpm --filter brain feedback:sweep --dry-run  only lists them
 *
 * Local only: it reads and writes the brain's SQLite file and nothing else. Stop the brain first, or run it
 * while the brain is idle.
 */
import path from "node:path";
import { parseFeedbackCommand } from "./feedback-command.js";
import { loadConfig } from "./config.js";
import { loadEnvFile } from "./env.js";
import { LocalStore } from "./local-store.js";

export interface SweepResult {
  found: number;
  saved: number;
  skipped: number;
  items: Array<{ turnId: string; rating: "up" | "down"; note: string; at: string }>;
}

/** Saves every earlier feedback message that is not saved yet. `dryRun` lists them without writing. */
export function sweepFeedback(store: LocalStore, userId: string, options: { dryRun?: boolean } = {}): SweepResult {
  const existing = new Set(store.feedback(userId).map((f) => `${f.turnId}\n${f.note ?? ""}`));
  const result: SweepResult = { found: 0, saved: 0, skipped: 0, items: [] };
  for (const { turn, previous } of store.allTurnsWithPrevious(userId)) {
    const command = parseFeedbackCommand(turn.request);
    if (!command) continue;
    result.found++;
    const target = previous ?? turn;
    if (existing.has(`${target.id}\n${command.note}`)) {
      result.skipped++;
      continue;
    }
    // Dated when I said it, so the feedback lines up with the answer it was about.
    const item = { turnId: target.id, rating: command.rating, note: command.note, at: turn.createdAt };
    result.items.push(item);
    if (!options.dryRun) {
      store.addFeedback({ turnId: item.turnId, userId, rating: item.rating, note: item.note, at: item.at });
      existing.add(`${target.id}\n${command.note}`);
      result.saved++;
    }
  }
  return result;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  loadEnvFile();
  const config = loadConfig();
  if (!config.ownerUserId) throw new Error("ASSISTANT_OWNER_USER_ID is not set. Run `pnpm run login` first.");
  const dryRun = process.argv.includes("--dry-run");
  const store = new LocalStore(path.join(config.dataDir, "assistant.sqlite"));
  try {
    const r = sweepFeedback(store, config.ownerUserId, { dryRun });
    for (const i of r.items) console.log(`${i.at}  ${i.rating === "up" ? "good" : "issue"}  ${i.note.slice(0, 120)}`);
    console.log(
      dryRun
        ? `${r.found} feedback messages found, ${r.items.length} not saved yet (dry run: nothing written).`
        : `${r.found} feedback messages found: ${r.saved} saved now, ${r.skipped} were already saved.`,
    );
  } finally {
    store.close();
  }
}
