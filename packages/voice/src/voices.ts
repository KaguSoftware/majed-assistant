import { LanguageSchema, type Language } from "./language.js";
import type { Run } from "./run.js";

export type VoiceQuality = "premium" | "enhanced" | "basic";

export interface InstalledVoice {
  /** The name as `say -v` takes it, for example "Ava (Premium)". */
  name: string;
  /** The name without its quality suffix, for example "Ava". */
  base: string;
  quality: VoiceQuality;
  locale: string;
}

const QUALITY_ORDER: Record<VoiceQuality, number> = { premium: 3, enhanced: 2, basic: 1 };
const QUALITY_SUFFIX = /\s*\((premium|enhanced)\)\s*$/i;

/** The voices used when VOICE_EN, VOICE_AR and VOICE_TR are not set. */
export const DEFAULT_VOICES: Record<Language, string> = { en: "Jamie", ar: "Majed", tr: "Yelda" };

/** Spoken instead when the chosen voice is not installed at all, so replies are never silent. */
export const FALLBACK_VOICES: Record<Language, string> = { en: "Samantha", ar: "Majed", tr: "Yelda" };

/** Takes a quality suffix off a name, so "Ava (Premium)" and "Ava" both mean the voice Ava. */
export function baseVoiceName(name: string): string {
  return name.replace(QUALITY_SUFFIX, "").trim();
}

/** Reads the output of `say -v ?`: "Ava (Premium)      en_US    # Hello!". */
export function parseSayVoices(stdout: string): InstalledVoice[] {
  const voices: InstalledVoice[] = [];
  for (const line of stdout.split("\n")) {
    const match = /^(.+?)\s+([A-Za-z]{2,3}[_-][A-Za-z0-9]+)\s*(?:#.*)?$/.exec(line.trimEnd());
    if (!match) continue;
    const name = match[1]!.trim();
    const suffix = QUALITY_SUFFIX.exec(name)?.[1]?.toLowerCase();
    voices.push({ name, base: baseVoiceName(name), quality: suffix === "premium" ? "premium" : suffix === "enhanced" ? "enhanced" : "basic", locale: match[2]! });
  }
  return voices;
}

/** The best installed version of the wanted voice: Premium, then Enhanced, then the basic one. Undefined when it is not installed at all. */
export function resolveVoice(installed: readonly InstalledVoice[], wanted: string): InstalledVoice | undefined {
  const base = baseVoiceName(wanted).toLowerCase();
  return installed
    .filter((voice) => voice.base.toLowerCase() === base)
    .sort((a, b) => QUALITY_ORDER[b.quality] - QUALITY_ORDER[a.quality])[0];
}


/** The voices installed right now, from `say -v ?`. None when `say` fails, so speech falls back to the system voice. */
export async function readInstalledVoices(run: Run): Promise<InstalledVoice[]> {
  try {
    return parseSayVoices((await run("say", ["-v", "?"], { timeoutMs: 10_000 })).stdout);
  } catch {
    return [];
  }
}

/** The voice to speak a language with: the chosen one at its best installed quality, else the fallback voice. Undefined means `say` uses the system voice. */
export function pickVoice(installed: readonly InstalledVoice[], wanted: string, language: Language): InstalledVoice | undefined {
  return resolveVoice(installed, wanted) ?? resolveVoice(installed, FALLBACK_VOICES[language]);
}

/** The `say -v` name for each language, picked as the Mac voice picks it. Undefined where nothing suitable is installed. */
export function pickVoices(installed: readonly InstalledVoice[], wanted: Record<Language, string>): Record<Language, string | undefined> {
  return Object.fromEntries(LanguageSchema.options.map((language) => [language, pickVoice(installed, wanted[language], language)?.name])) as Record<Language, string | undefined>;
}
