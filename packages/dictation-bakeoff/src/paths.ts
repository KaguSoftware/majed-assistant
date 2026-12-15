import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The root of the checkout this runs in: the nearest parent holding pnpm-workspace.yaml. */
export function repoRoot(from: string = dirname(fileURLToPath(import.meta.url))): string {
  let dir = resolve(from);
  for (;;) {
    if (existsSync(join(dir, "pnpm-workspace.yaml"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) throw new Error("repo root not found (no pnpm-workspace.yaml above this package)");
    dir = parent;
  }
}

export const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
/** Recordings and manifest: under data/, which is gitignored. They never leave this Mac. */
export const clipsDir = (root: string) => join(root, "data", "dictation-bakeoff", "clips");
/** Per-clip transcripts: gitignored, local only. */
export const resultsDir = (root: string) => join(root, "evals", "dictation-results");
export const SCRIPT_FILE = join(packageDir, "script", "script.json");
export const DEFAULT_VOCABULARY_FILE = join(packageDir, "script", "bakeoff-vocabulary.json");
