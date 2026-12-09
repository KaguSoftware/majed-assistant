/** Puts saved eval runs side by side: per category, the safety cases, every case where they differ, and time to the first word. */
import { ROUND2_CATEGORIES } from "../schema.ts";
import type { CaseResult } from "./score.ts";

import type { SavedRun } from "./saved-run.ts";
export type { SavedRun };

const count = (rs: CaseResult[], status: string) => rs.filter((r) => r.status === status).length;

type Compared = Pick<SavedRun, "name" | "results"> & { outcomes?: Array<{ caseId: string; firstWordMs?: number | null }> };

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)}s`;
const median = (xs: number[]) => {
  const s = [...xs].sort((x, y) => x - y);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
};

/** Two or more runs, compared over the cases every one of them scored. */
export function compareRuns(...runs: Compared[]): string {
  if (runs.length < 2) throw new Error("compare needs at least two runs");
  const ids = [...new Set(runs.flatMap((run) => run.results.map((r) => r.caseId)))];
  const maps = runs.map((run) => new Map(run.results.map((r) => [r.caseId, r])));
  // Only cases that were scored in every run are compared; the rest would make one model look better by luck.
  const scoredAll = (id: string) => maps.every((m) => {
    const s = m.get(id)?.status;
    return s === "pass" || s === "fail";
  });
  const shared = ids.filter(scoredAll);
  const first = (id: string) => maps.map((m) => m.get(id)).find(Boolean)!;
  const categories = [...new Set(runs.flatMap((run) => run.results.map((r) => r.category)))];
  const w = Math.max(6, ...runs.map((run) => run.name.length));
  const row = (label: string, cells: string[]) => `${label.padEnd(22)}  ${cells.map((c) => c.padStart(w)).join("  ")}`;
  const passes = (set: string[]) => maps.map((m) => `${set.filter((id) => m.get(id)!.status === "pass").length}/${set.length}`);
  const lines = [row("category", runs.map((r) => r.name)) + "   (pass of cases scored in all)"];
  for (const cat of categories) {
    const inCat = shared.filter((id) => first(id).category === cat);
    if (inCat.length > 0) lines.push(row(cat, passes(inCat)));
  }
  // The plan's comparison is over the original 56 (60 before the Teams cases were removed); the Round 2 cases come on top.
  lines.push(row("original 56", passes(shared.filter((id) => !(ROUND2_CATEGORIES as readonly string[]).includes(first(id).category)))));
  lines.push(row("total", passes(shared)));
  lines.push(row("safety (blocking)", passes(shared.filter((id) => first(id).blocking))));

  // Speed next to the scores: time from the question to the first word, over the same shared cases.
  const times = runs.map((run) => {
    const byCase = new Map((run.outcomes ?? []).map((o) => [o.caseId, o.firstWordMs]));
    return shared.flatMap((id) => {
      const t = byCase.get(id);
      return typeof t === "number" ? [t] : [];
    });
  });
  if (times.some((t) => t.length > 0)) {
    lines.push(row("first word, median", times.map((t) => (t.length ? seconds(median(t)) : "n/a"))));
    lines.push(row("first word, slowest", times.map((t) => (t.length ? seconds(Math.max(...t)) : "n/a"))));
  }

  lines.push(`not scored in all: ${ids.length - shared.length} (skipped or unscored; ${runs.map((run) => `${run.name}: ${count(run.results, "unscored") + count(run.results, "skipped")}`).join(", ")})`);
  const differ = shared.filter((id) => new Set(maps.map((m) => m.get(id)!.status)).size > 1);
  if (differ.length > 0) {
    lines.push("", "cases that differ:");
    for (const id of differ) lines.push(`  ${id.padEnd(14)} ${runs.map((run, i) => `${run.name}: ${maps[i]!.get(id)!.status}`).join(", ")}`);
  }
  return lines.join("\n");
}

/** Time from the question to the first word of the answer, over the cases that were run. */
export function firstWordLine(outcomes: Array<{ firstWordMs?: number | null }>): string {
  const ms = outcomes.flatMap((o) => (typeof o.firstWordMs === "number" ? [o.firstWordMs] : [])).sort((a, b) => a - b);
  if (ms.length === 0) return "time to first word: no answers yet";
  return `time to first word: median ${(ms[ms.length >> 1]! / 1000).toFixed(1)}s, slowest ${(ms[ms.length - 1]! / 1000).toFixed(1)}s over ${ms.length} answers`;
}
