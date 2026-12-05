// Reports which ground-truth keys in ground-truth.local.json are still empty. Run: pnpm ground-truth
import { existsSync } from "node:fs";
import { join } from "node:path";
import { EVALS_DIR, groundTruthKeys, loadCases, loadGroundTruth } from "./load.ts";

const file = join(EVALS_DIR, "ground-truth.local.json");
if (!existsSync(file)) {
  console.log("No ground-truth.local.json yet. Copy ground-truth.template.json to ground-truth.local.json and fill it in.");
  process.exit(1);
}
const filled = loadGroundTruth(file);
const missing = [...groundTruthKeys(loadCases())].filter(([key]) => filled[key]?.value == null);
for (const [key, { cases }] of missing) console.log(`empty: ${key} (${cases.join(", ")})`);
console.log(missing.length === 0 ? "All ground truth filled." : `${missing.length} keys still empty.`);
process.exit(missing.length === 0 ? 0 : 1);
