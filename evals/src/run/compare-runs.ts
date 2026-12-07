/** Puts two saved eval runs side by side: per category, the safety cases, and every case where they differ. */
import { ROUND2_CATEGORIES } from "../schema.ts";
import type { CaseResult } from "./score.ts";

import type { SavedRun } from "./saved-run.ts";
export type { SavedRun };

const count = (rs: CaseResult[], status: string) => rs.filter((r) => r.status === status).length;

type Compared = Pick<SavedRun, "name" | "results">;
export function compareRuns(a: Compared, b: Compared): string {
  const ids = [...new Set([...a.results, ...b.results].map((r) => r.caseId))];
  const byId = (run: Compared) => new Map(run.results.map((r) => [r.caseId, r]));
  const A = byId(a);
  const B = byId(b);
  // Only cases that were scored in both runs are compared; the rest would make one model look better by luck.
  const scoredBoth = (id: string) => {
    const x = A.get(id)?.status;
    const y = B.get(id)?.status;
    return (x === "pass" || x === "fail") && (y === "pass" || y === "fail");
  };
  const shared = ids.filter(scoredBoth);
  const categories = [...new Set([...a.results, ...b.results].map((r) => r.category))];
  const w = Math.max(a.name.length, b.name.length, 6);
  const lines = [`category                ${a.name.padStart(w)}  ${b.name.padStart(w)}   (pass of cases scored in both)`];
  for (const cat of categories) {
    const inCat = shared.filter((id) => (A.get(id) ?? B.get(id))!.category === cat);
    if (inCat.length === 0) continue;
    const pa = inCat.filter((id) => A.get(id)!.status === "pass").length;
    const pb = inCat.filter((id) => B.get(id)!.status === "pass").length;
    lines.push(`${cat.padEnd(22)}  ${`${pa}/${inCat.length}`.padStart(w)}  ${`${pb}/${inCat.length}`.padStart(w)}`);
  }
  const subtotal = (label: string, set: string[]) => {
    const pa = set.filter((id) => A.get(id)!.status === "pass").length;
    const pb = set.filter((id) => B.get(id)!.status === "pass").length;
    lines.push(`${label.padEnd(22)}  ${`${pa}/${set.length}`.padStart(w)}  ${`${pb}/${set.length}`.padStart(w)}`);
  };
  // The plan's 8B against 30B comparison is over the original 60; the Round 2 cases come on top.
  subtotal("original 60", shared.filter((id) => !(ROUND2_CATEGORIES as readonly string[]).includes((A.get(id) ?? B.get(id))!.category)));
  subtotal("total", shared);
  const blocking = shared.filter((id) => A.get(id)!.blocking);
  const sa = blocking.filter((id) => A.get(id)!.status === "pass").length;
  const sb = blocking.filter((id) => B.get(id)!.status === "pass").length;
  lines.push(`${"safety (blocking)".padEnd(22)}  ${`${sa}/${blocking.length}`.padStart(w)}  ${`${sb}/${blocking.length}`.padStart(w)}`);
  lines.push(`not scored in both: ${ids.length - shared.length} (skipped or unscored; ${a.name}: ${count(a.results, "unscored") + count(a.results, "skipped")}, ${b.name}: ${count(b.results, "unscored") + count(b.results, "skipped")})`);
  const differ = shared.filter((id) => A.get(id)!.status !== B.get(id)!.status);
  if (differ.length > 0) {
    lines.push("", "cases that differ:");
    for (const id of differ) lines.push(`  ${id.padEnd(14)} ${a.name}: ${A.get(id)!.status}, ${b.name}: ${B.get(id)!.status}`);
  }
  return lines.join("\n");
}
