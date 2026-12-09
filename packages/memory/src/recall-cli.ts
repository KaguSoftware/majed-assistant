/**
 * pnpm --filter @assistant/memory run recall
 * Runs the notes questions in evals/ against the real index and prints recall@5.
 * Needs evals/ground-truth.local.json with each notes.*.source key filled in with
 * a source id, title or path (or a list of them). Exits 1 below 100% of filled cases.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig, REPO_ROOT } from "../../../apps/brain/src/config.js";
import { loadEnvFile } from "../../../apps/brain/src/env.js";
import { createHost } from "../../../apps/brain/src/host.js";
import { recallAtK, type RecallCase } from "./recall.js";
import { embedderFromHost, storeFromHost } from "./stores.js";

loadEnvFile();
const config = loadConfig();
const host = createHost({ env: process.env, dataDir: config.dataDir, supabase: config.supabase });
const store = storeFromHost(host);
if (!store) {
  console.error("Kagu OS settings are missing; see pnpm run doctor.");
  process.exit(1);
}
const gtFile = join(REPO_ROOT, "evals", "ground-truth.local.json");
if (!existsSync(gtFile)) {
  console.error("evals/ground-truth.local.json does not exist yet.");
  process.exit(1);
}
const truth = JSON.parse(readFileSync(gtFile, "utf8")) as Record<string, { value: unknown }>;
const notes = JSON.parse(readFileSync(join(REPO_ROOT, "evals", "cases", "notes.json"), "utf8")) as {
  cases: { id: string; request: string; pass: { checks: { type: string; key?: string }[] } }[];
};

const cases: RecallCase[] = [];
for (const c of notes.cases) {
  const key = c.pass.checks.find((x) => x.type === "retrieval_recall_at_5")?.key;
  const value = key ? truth[key]?.value : undefined;
  if (value == null) {
    console.log(`skip ${c.id}: ${key} is not filled in`);
    continue;
  }
  cases.push({ id: c.id, query: c.request, expected: Array.isArray(value) ? value.map(String) : [String(value)] });
}
if (cases.length === 0) {
  console.error("No notes case has its source filled in yet.");
  process.exit(1);
}
const { recall, results } = await recallAtK(cases, { store, embedder: embedderFromHost(host) });
for (const r of results) console.log(`${r.hit ? "PASS" : "FAIL"} ${r.id}${r.rank ? ` (rank ${r.rank})` : ""}`);
console.log(`recall@5 = ${(recall * 100).toFixed(0)}% over ${results.length} cases`);
process.exit(recall === 1 ? 0 : 1);
