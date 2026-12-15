import { existsSync } from "node:fs";
import { homedir } from "node:os";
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
/**
 * Recordings and manifest. Outside every checkout and worktree, so removing a worktree cannot delete them. They never
 * leave this Mac and are never training data. `--dir` overrides.
 */
export const clipsDir = (home: string = homedir()) => join(home, "Library", "Application Support", "habibi", "dictation-bakeoff", "clips");
/** Per-clip transcripts: gitignored, local only. */
export const resultsDir = (root: string) => join(root, "evals", "dictation-results");
export const SCRIPT_FILE = join(packageDir, "script", "script.json");
export const DEFAULT_VOCABULARY_FILE = join(packageDir, "script", "bakeoff-vocabulary.json");
