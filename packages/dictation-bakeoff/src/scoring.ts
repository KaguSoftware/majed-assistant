import { normalize } from "./normalize.ts";
import type { Lang } from "./script.ts";

export interface WordErrors {
  substitutions: number;
  deletions: number;
  insertions: number;
  refWords: number;
}

/** Word-level Levenshtein over normalised words. `strict` is the Arabic spelling-sensitive normalisation. */
export function wordErrors(reference: string, hypothesis: string, lang: Lang, strict = false): WordErrors {
  const ref = normalize(reference, lang, { strict });
  const hyp = normalize(hypothesis, lang, { strict });
  const n = ref.length;
  const m = hyp.length;
  // Each cell carries the edit counts that got there.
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

const rate = (e: WordErrors, hypothesisWords: number) => (e.refWords === 0 ? (hypothesisWords === 0 ? 0 : 1) : errorCount(e) / e.refWords);

/** Per-clip WER = errors / reference words (can exceed 1). */
export function wordErrorRate(reference: string, hypothesis: string, lang: Lang, strict = false): number {
  return rate(wordErrors(reference, hypothesis, lang, strict), normalize(hypothesis, lang, { strict }).length);
}

/**
 * The best match among the accepted references (the sentence's text and its `accept` variants): the one with the
 * fewest word errors, the first on a tie. Its counts are returned, so aggregates use that reference's word count.
 */
export function bestMatch(references: readonly string[], hypothesis: string, lang: Lang, strict = false): WordErrors {
  let best: WordErrors | undefined;
  for (const ref of references) {
    const e = wordErrors(ref, hypothesis, lang, strict);
    if (!best || errorCount(e) < errorCount(best)) best = e;
  }
  if (!best) throw new Error("no reference");
  return best;
}

/** Whole sentence right after normalisation, against any accepted reference. */
export function sentenceExact(references: readonly string[], hypothesis: string, lang: Lang): boolean {
  const hyp = normalize(hypothesis, lang).join(" ");
  return hyp !== "" && references.some((r) => normalize(r, lang).join(" ") === hyp);
}

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
const dashes = (s: string) => s.replace(/[\u2010\u2011]/g, "-");

/**
 * Whether `term` appears in `text` on word boundaries. A letter or digit on either side is not a boundary, and neither
 * is a hyphen joining a letter ("Kagu" is not found in "Kagu-video", "Kagu-OS" is a miss for "Kagu OS"; "PR-123" does hold "PR"), but a tatweel
 * is ("الـPR" holds PR). U+2010 and U+2011 count as "-". Spaces inside a term match any run of whitespace. Case
 * sensitive unless `ignoreCase`; then "PR's" also counts for "PRs" (a possessive, not a plural, so only the
 * case-insensitive number forgives it). Other punctuation is left alone: "Kagu OS." contains "Kagu OS".
 */
export function containsTerm(text: string, term: string, ignoreCase: boolean): boolean {
  const body = dashes(term.normalize("NFKC")).split(/\s+/).map(escapeRegex).join("\\s+");
  const variants = [body];
  if (ignoreCase && /s$/.test(term)) variants.push(body.replace(/s$/, "['\u2019]s"));
  const before = "(?:(?<=\\u0640)|(?<![\\p{L}\\p{N}])(?<![\\p{L}]-))";
  const after = "(?![\\p{L}\\p{N}])(?!-\\p{L})";
  const re = new RegExp(`${before}(?:${variants.join("|")})${after}`, ignoreCase ? "iu" : "u");
  return re.test(dashes(text.normalize("NFKC")));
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

const wordsOf = (text: string) => text.toLowerCase().match(/\p{L}+/gu) ?? [];
const commonPrefix = (a: string, b: string) => {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return i;
};
/** Two words share a stem when they are equal, or both have 4 or more letters and begin with the same 4 letters. */
const sharesStem = (a: string, b: string) => a === b || (Math.min(a.length, b.length) >= 4 && commonPrefix(a, b) >= 4);

/**
 * List terms that show up in the output (exactly as written) although no word of the reference, or of an accepted
 * spelling of it, shares a stem with any word of the term: the engine turned ordinary words into a list term ("cargo"
 * into "Kagu"). An ordinary near-miss ("pull requests" heard as "pull request") is not a false correction.
 */
export function falseCorrections(listTerms: readonly string[], references: readonly string[], hypothesis: string): string[] {
  const refWords = references.flatMap(wordsOf);
  return listTerms.filter((t) => containsTerm(hypothesis, t, false) && !wordsOf(t).some((tw) => refWords.some((rw) => sharesStem(rw, tw))));
}
