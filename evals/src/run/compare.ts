/**
 * Prints two saved eval runs side by side.
 *
 *   node src/run/compare.ts qwen3-8b qwen3-30b-a3b qwen3-30b-instruct   (two or more runs)
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { EVALS_DIR } from "../load.ts";
import { compareRuns } from "./compare-runs.ts";
import { parseSavedRun, type SavedRun } from "./saved-run.ts";

function load(name: string): SavedRun {
  const file = join(EVALS_DIR, "local", "runs", `${name}.json`);
  if (!existsSync(file)) {
    console.error(`No saved run called ${name}. Run it first (pnpm --filter evals eval:8b, eval:30b, eval:30b-instruct or eval:default).`);
    process.exit(1);
  }
  return parseSavedRun(readFileSync(file, "utf8"), file);
}

const names = process.argv.slice(2);
if (names.length < 2) {
  console.error("usage: node src/run/compare.ts <run name> <run name> [<run name> ...]");
  process.exit(1);
}
console.log(compareRuns(...names.map(load)));
