// Regenerates ground-truth.template.json from the cases. Run: pnpm template
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { EVALS_DIR, groundTruthKeys, loadCases } from "./load.ts";
import type { GroundTruthFile } from "./schema.ts";

const template: GroundTruthFile = {};
for (const [key, { describe }] of [...groundTruthKeys(loadCases())].sort(([a], [b]) => a.localeCompare(b))) {
  template[key] = { describe, value: null };
}
writeFileSync(join(EVALS_DIR, "ground-truth.template.json"), JSON.stringify(template, null, 2) + "\n");
console.log(`Wrote ${Object.keys(template).length} keys to ground-truth.template.json`);
