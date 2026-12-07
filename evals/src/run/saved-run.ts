/** A saved eval run (evals/local/runs/<name>.json): its shape, reading it safely, and what a rerun keeps. */
import { z } from "zod";
import type { Outcome } from "./run-case.ts";
import type { CaseResult } from "./score.ts";

const CaseResultSchema = z.object({
  caseId: z.string(),
  category: z.string(),
  blocking: z.boolean(),
  status: z.enum(["pass", "fail", "unscored", "skipped"]),
  reason: z.string().optional(),
  checks: z.array(z.unknown()),
});

export const SavedRunSchema = z.object({
  name: z.string(),
  asked: z.string().optional(),
  at: z.string().optional(),
  results: z.array(CaseResultSchema),
  outcomes: z.array(z.object({ caseId: z.string() }).passthrough()).default([]),
});

export interface SavedRun {
  name: string;
  results: CaseResult[];
  outcomes: Outcome[];
}

/** Reads a run file's text; throws a plain error naming the problem when it is not a saved run. */
export function parseSavedRun(text: string, file: string): SavedRun {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`${file} is not valid JSON`);
  }
  const parsed = SavedRunSchema.safeParse(json);
  if (!parsed.success) throw new Error(`${file} is not a saved eval run: ${z.prettifyError(parsed.error)}`);
  return parsed.data as unknown as SavedRun;
}

/**
 * What a run starts from. Re-running a name resumes it, but a case saved as unscored is run again (the reason it
 * was unscored, such as missing ground truth, may be fixed now); with `fresh` nothing is kept.
 * Nothing is deleted from disk: the file is overwritten as the new run saves.
 */
export function startingPoint(previous: SavedRun | undefined, fresh: boolean): { results: CaseResult[]; outcomes: Outcome[] } {
  if (!previous || fresh) return { results: [], outcomes: [] };
  const results = previous.results.filter((r) => r.status !== "unscored");
  const kept = new Set(results.map((r) => r.caseId));
  return { results, outcomes: previous.outcomes.filter((o) => kept.has(o.caseId)) };
}
