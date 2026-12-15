import type { Lang } from "./script.ts";

export interface NormalizeOptions {
  /** Arabic only: skip the folding of alef, ta marbuta and alef maqsura forms and keep digits as they are. */
  strict?: boolean;
}

const EN_UNITS: Record<string, number> = { zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19 };
const EN_TENS: Record<string, number> = { twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };
const TR_UNITS: Record<string, number> = { sıfır: 0, bir: 1, iki: 2, üç: 3, dört: 4, beş: 5, altı: 6, yedi: 7, sekiz: 8, dokuz: 9 };
const TR_TENS: Record<string, number> = { on: 10, yirmi: 20, otuz: 30, kırk: 40, elli: 50, altmış: 60, yetmiş: 70, seksen: 80, doksan: 90 };

/** Number words become digits for en and tr: "twenty one" and "21" are the same word; 0-99 only. */
function numberWordsToDigits(words: string[], lang: Lang): string[] {
  if (lang !== "en" && lang !== "tr") return words;
  const units = lang === "en" ? EN_UNITS : TR_UNITS;
  const tens = lang === "en" ? EN_TENS : TR_TENS;
  const out: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i]!;
    const next = words[i + 1];
    if (w in tens) {
      const unit = next !== undefined && next in units && units[next]! > 0 ? units[next]! : undefined;
      out.push(String(tens[w]! + (unit ?? 0)));
      if (unit !== undefined) i++;
    } else if (w in units) out.push(String(units[w]));
    else if (lang === "en" && w in EN_UNITS) out.push(String(EN_UNITS[w]));
    else out.push(w);
  }
  return out;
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
 *  8. English and Turkish number words 0-99 become digits ("twenty one" is "21"). Arabic number words and larger
 *     numbers are left as written: the script avoids them.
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
  return numberWordsToDigits(t.split(/\s+/).filter(Boolean), lang);
}
