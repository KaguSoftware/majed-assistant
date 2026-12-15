import type { Lang } from "./script.ts";

export interface NormalizeOptions {
  /** Arabic only: skip the folding of alef, ta marbuta and alef maqsura forms and keep digits as they are. */
  strict?: boolean;
}

/**
 * Normalisation applied to reference AND hypothesis before word error rate:
 *  1. Unicode NFKC; U+2010 and U+2011 hyphens become "-".
 *  2. Lowercase. Turkish first maps I -> dotless i and dotted capital I -> i, so "IŞIK" is "ışık" and "İstanbul" is
 *     "istanbul". Other languages use plain lowercase, with any leftover combining dot above removed.
 *  3. Arabic diacritics (U+064B-U+065F, dagger alef U+0670) and tatweel (U+0640) removed. A tatweel right before a
 *     Latin letter ("الـPR") becomes a space instead, so the Latin term is its own word.
 *  4. Arabic, unless `strict`: alef with hamza or madda (أ إ آ) becomes ا, ة becomes ه, ى becomes ي, and Arabic-Indic
 *     and Persian digits become Latin digits.
 *  5. Apostrophes deleted without a gap, so Turkish "Kagu'ya" and "Kaguya" match.
 *  6. Every other punctuation or symbol (Unicode P and S classes, including the Arabic comma and question mark)
 *     becomes a space, so "e-mail" is two words.
 *  7. Whitespace collapsed and split.
 * Number words are NOT folded to digits: folding "on", "altı" or "yedi" would also fold ordinary words. Sentences where a
 * number can come out as a word or a digit list both forms in their `accept` list instead.
 */
export function normalize(text: string, lang: Lang, options: NormalizeOptions = {}): string[] {
  let t = text.normalize("NFKC").replace(/[‐‑]/g, "-");
  if (lang === "tr") t = t.replace(/İ/g, "i").replace(/I/g, "ı");
  t = t.toLowerCase().replace(/̇/g, "");
  t = t.replace(/ـ(?=[A-Za-z])/g, " ").replace(/[ً-ٰٟـ]/g, "");
  if (lang === "ar" && !options.strict) {
    t = t.replace(/[أإآ]/g, "ا").replace(/ة/g, "ه").replace(/ى/g, "ي");
    t = t.replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660)).replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0));
  }
  t = t.replace(/['’‘ʼ`]/g, "");
  t = t.replace(/[\p{P}\p{S}]/gu, " ");
  return t.split(/\s+/).filter(Boolean);
}
