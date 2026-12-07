/**
 * Prints two saved eval runs side by side.
 *
 *   node src/run/compare.ts qwen3-8b qwen3-30b-a3b
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { EVALS_DIR } from "../load.ts";
import { compareRuns } from "./compare-runs.ts";
import { parseSavedRun, type SavedRun } from "./saved-run.ts";

function load(name: string): SavedRun {
  const file = join(EVALS_DIR, "local", "runs", `${name}.json`);
  if (!existsSync(file)) {
    console.error(`No saved run called ${name}. Run it first (pnpm --filter evals eval:8b or eval:30b).`);
    process.exit(1);
  }
  return parseSavedRun(readFileSync(file, "utf8"), file);
}

const [first, second] = process.argv.slice(2);
if (!first || !second) {
  console.error("usage: node src/run/compare.ts <run name> <run name>");
  process.exit(1);
}
console.log(compareRuns(load(first), load(second)));
