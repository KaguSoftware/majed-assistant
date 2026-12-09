import { z } from "zod";

export const LanguageSchema = z.enum(["en", "ar", "tr"]);
export type Language = z.infer<typeof LanguageSchema>;

/** The built-in macOS voices, checked by `pnpm run doctor`. */
export const VOICES: Record<Language, string> = { en: "Samantha", ar: "Majed", tr: "Yelda" };

const ARABIC = /[؀-ۿݐ-ݿ]/g;
const LATIN = /[A-Za-z]/g;
const TURKISH_ONLY = /[ğĞşŞıİ]/g;

/** Picks the language of a reply from its script. Arabic letters win when they are the larger share; Turkish-only letters mark Turkish. */
export function detectReplyLanguage(text: string): Language {
  const arabic = text.match(ARABIC)?.length ?? 0;
  const latin = text.match(LATIN)?.length ?? 0;
  if (arabic > latin) return "ar";
  return (text.match(TURKISH_ONLY)?.length ?? 0) > 0 ? "tr" : "en";
}
