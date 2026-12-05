import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CaseFile, GroundTruthFile, Suite, type EvalCase } from "./schema.ts";

export const EVALS_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}

export function loadSuite(): Suite {
  return Suite.parse(readJson(join(EVALS_DIR, "suite.json")));
}

/** Loads and validates every cases/*.json file. Throws a zod error naming the bad file. */
export function loadCases(): EvalCase[] {
  const dir = join(EVALS_DIR, "cases");
  const files = readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
  return files.flatMap((file) => {
    const parsed = CaseFile.safeParse(readJson(join(dir, file)));
    if (!parsed.success) throw new Error(`cases/${file}: ${parsed.error.message}`);
    return parsed.data.cases;
  });
}

/** Every ground-truth key the cases refer to, with what to put in it. */
export function groundTruthKeys(cases: EvalCase[]): Map<string, { describe: string; cases: string[] }> {
  const keys = new Map<string, { describe: string; cases: string[] }>();
  for (const c of cases) {
    for (const check of c.pass.checks) {
      if (check.type !== "answer_matches_ground_truth" && check.type !== "retrieval_recall_at_5") continue;
      const entry = keys.get(check.key);
      if (entry) entry.cases.push(c.id);
      else keys.set(check.key, { describe: check.describe, cases: [c.id] });
    }
  }
  return keys;
}

export function loadGroundTruth(file: string): GroundTruthFile {
  return GroundTruthFile.parse(readJson(file));
}
