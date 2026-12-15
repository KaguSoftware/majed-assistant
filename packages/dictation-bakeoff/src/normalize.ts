import type { Lang } from "./script.ts";

/**
 * Normalisation applied to reference AND hypothesis before word error rate:
 *  1. Unicode NFKC.
 *  2. Lowercase. Turkish first maps I -> i-dotless and dotted capital I -> i, so "IŞIK" is "ışık" and "İstanbul" is
 *     "istanbul". Other languages use the plain lowercase, with any leftover combining dot above removed.
 *  3. Arabic diacritics (harakat U+064B-U+065F, dagger alef U+0670) and tatweel (U+0640) removed.
 *     Alef/hamza and ta marbuta/ha variants are NOT unified: a different spelling counts as an error.
 *  4. Apostrophes (' and the curly ones) deleted without a gap, so Turkish "Kagu'ya" and "Kaguya" match.
 *  5. Every other punctuation or symbol (Unicode P and S classes, including Arabic comma and question mark) becomes
 *     a space, so "e-mail" is two words.
 *  6. Whitespace collapsed and split.
 * Digits are left as they are: "5" and "five" are different words. Whatever the engine writes is scored.
 */
export function normalize(text: string, lang: Lang): string[] {
  let t = text.normalize("NFKC");
  if (lang === "tr") t = t.replace(/İ/g, "i").replace(/I/g, "ı");
  t = t.toLowerCase().replace(/̇/g, "");
  t = t.replace(/[ً-ٰٟـ]/g, "");
  t = t.replace(/['’‘ʼ`]/g, "");
  t = t.replace(/[\p{P}\p{S}]/gu, " ");
  return t.split(/\s+/).filter(Boolean);
}
