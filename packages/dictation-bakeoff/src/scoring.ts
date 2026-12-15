import { normalize } from "./normalize.ts";
import type { Lang } from "./script.ts";

export interface WordErrors {
  substitutions: number;
  deletions: number;
  insertions: number;
  refWords: number;
}

/** Word-level Levenshtein over normalised words. */
export function wordErrors(reference: string, hypothesis: string, lang: Lang): WordErrors {
  const ref = normalize(reference, lang);
  const hyp = normalize(hypothesis, lang);
  const n = ref.length;
  const m = hyp.length;
  // cost[i][j] = edits to turn ref[0..i) into hyp[0..j); counts carried alongside.
  type Cell = { cost: number; s: number; d: number; i: number };
  let prev: Cell[] = Array.from({ length: m + 1 }, (_, j) => ({ cost: j, s: 0, d: 0, i: j }));
  for (let i = 1; i <= n; i++) {
    const row: Cell[] = [{ cost: i, s: 0, d: i, i: 0 }];
    for (let j = 1; j <= m; j++) {
      const diag = prev[j - 1]!;
      const up = prev[j]!;
      const left = row[j - 1]!;
      if (ref[i - 1] === hyp[j - 1]) {
        row.push({ ...diag });
        continue;
      }
      const options: Cell[] = [
        { cost: diag.cost + 1, s: diag.s + 1, d: diag.d, i: diag.i },
        { cost: up.cost + 1, s: up.s, d: up.d + 1, i: up.i },
        { cost: left.cost + 1, s: left.s, d: left.d, i: left.i + 1 },
      ];
      row.push(options.reduce((best, c) => (c.cost < best.cost ? c : best)));
    }
    prev = row;
  }
  const end = prev[m]!;
  return { substitutions: end.s, deletions: end.d, insertions: end.i, refWords: n };
}

export function errorCount(e: WordErrors): number {
  return e.substitutions + e.deletions + e.insertions;
}

/** Per-clip WER = errors / reference words (can exceed 1). */
export function wordErrorRate(reference: string, hypothesis: string, lang: Lang): number {
  const e = wordErrors(reference, hypothesis, lang);
  return e.refWords === 0 ? (normalize(hypothesis, lang).length === 0 ? 0 : 1) : errorCount(e) / e.refWords;
}

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

/**
 * Whether `term` appears in `text` on word boundaries (a letter or digit on either side is not a boundary), so
 * "PR" is not found in "PRs" or "sprint". Spaces inside a term match any run of whitespace. Case sensitive unless
 * `ignoreCase`. Punctuation in the text is left alone, so "Kagu OS." still contains "Kagu OS".
 */
export function containsTerm(text: string, term: string, ignoreCase: boolean): boolean {
  const body = term.split(/\s+/).map(escapeRegex).join("\\s+");
  const re = new RegExp(`(?<![\\p{L}\\p{N}])${body}(?![\\p{L}\\p{N}])`, ignoreCase ? "iu" : "u");
  return re.test(text.normalize("NFKC"));
}

export interface TermScore {
  total: number;
  exact: number;
  caseInsensitive: number;
}

export function termScore(terms: readonly string[], hypothesis: string): TermScore {
  return {
    total: terms.length,
    exact: terms.filter((t) => containsTerm(hypothesis, t, false)).length,
    caseInsensitive: terms.filter((t) => containsTerm(hypothesis, t, true)).length,
  };
}
