import { existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { Manifest } from "./manifest.ts";
import type { Clip, Runner } from "./runners/types.ts";
import { ExecError } from "./runners/exec.ts";
import { TranscriptionSchema, UnavailableError } from "./runners/types.ts";
import { bestMatch, errorCount, falseCorrections, sentenceExact, termScore } from "./scoring.ts";
import { CategorySchema, LangSchema, references, sentenceHash, type Category, type Lang, type Script, type Sentence } from "./script.ts";
import { sharedVocabulary, type VocabularyTerm } from "./vocabulary.ts";

export interface ScriptedClip extends Clip {
  sentence: Sentence;
  /** The sentence changed since this take was recorded (text or accepted spellings). */
  changed?: boolean;
}

export const RowSchema = z.object({
  engine: z.string(),
  clipId: z.string(),
  category: CategorySchema,
  lang: LangSchema,
  reference: z.string(),
  hypothesis: z.string(),
  seconds: z.number().nonnegative(),
  audioSeconds: z.number().nonnegative(),
  /** False when `seconds` is not a processing time (Apple's real-time replay). */
  speedComparable: z.boolean(),
  firstDeltaSeconds: z.number().nonnegative().optional(),
  lagSeconds: z.number().nonnegative().optional(),
  note: z.string().optional(),
  refWords: z.number().int().nonnegative(),
  errors: z.number().int().nonnegative(),
  wer: z.number().nonnegative(),
  /** Arabic spelling-sensitive word errors (same as `errors` for other languages). */
  errorsStrict: z.number().int().nonnegative(),
  refWordsStrict: z.number().int().nonnegative(),
  termTotal: z.number().int().nonnegative(),
  termExact: z.number().int().nonnegative(),
  termCaseInsensitive: z.number().int().nonnegative(),
  /** The clip's terms this engine was actually given (its `vocabularyUsed`), and how many came out exactly. */
  termGivenTotal: z.number().int().nonnegative(),
  termGivenExact: z.number().int().nonnegative(),
  /** The clip's terms this engine was not given (no list, or beyond its own limit). */
  termNotGivenTotal: z.number().int().nonnegative(),
  termNotGivenExact: z.number().int().nonnegative(),
  /** How many list terms the engine used (the terms themselves are in engines.json). */
  vocabularyUsedCount: z.number().int().nonnegative(),
  /** The server repeated this request after a 500: its time is left out of the speed figures. */
  retried: z.boolean().optional(),
  /** List terms in the output that no word of the reference shares a stem with: ordinary words "corrected" toward the list. */
  falseCorrections: z.number().int().nonnegative(),
  falseCorrectionTerms: z.array(z.string()),
  /** The whole sentence is right after normalisation (against the text or any accepted variant). */
  sentenceExact: z.boolean(),
  empty: z.boolean(),
  /** Set when the engine threw: the clip is excluded from scores, counted as an error, and as 100% in the failure-inclusive WER. */
  error: z.string().optional(),
});
export type Row = z.infer<typeof RowSchema>;

/** Kept clips from the manifest whose WAV exists, in script order. */
export function collectClips(script: Script, manifest: Manifest, dir: string, exists: (p: string) => boolean = existsSync): ScriptedClip[] {
  const kept = new Map(manifest.clips.filter((c) => c.status === "kept" && c.file).map((c) => [c.id, c]));
  const clips: ScriptedClip[] = [];
  for (const sentence of script.sentences) {
    const entry = kept.get(sentence.id);
    if (!entry?.file || !exists(join(dir, entry.file))) continue;
    clips.push({ id: sentence.id, path: join(dir, entry.file), durationSeconds: entry.durationSeconds ?? 0, sentence, ...(entry.sentenceHash !== sentenceHash(sentence) ? { changed: true } : {}) });
  }
  return clips;
}

export interface Filters {
  category?: Category | undefined;
  limit?: number | undefined;
}

/** `--category` keeps one category. `--limit n` takes n clips spread round-robin across the categories, in script order. */
export function filterClips(clips: readonly ScriptedClip[], f: Filters): ScriptedClip[] {
  const picked = f.category ? clips.filter((c) => c.sentence.category === f.category) : [...clips];
  if (f.limit === undefined) return picked;
  const groups = new Map<Category, ScriptedClip[]>();
  for (const c of picked) groups.set(c.sentence.category, [...(groups.get(c.sentence.category) ?? []), c]);
  const taken = new Set<string>();
  for (let round = 0; taken.size < f.limit && round < picked.length; round++) {
    for (const g of groups.values()) {
      const c = g[round];
      if (c && taken.size < f.limit) taken.add(c.id);
    }
  }
  return picked.filter((c) => taken.has(c.id));
}

export function scoreRow(engine: string, clip: ScriptedClip, hypothesis: string, seconds: number, speedComparable = true, listTerms: readonly string[] = [], extras: RowExtras = {}, usedTerms: ReadonlySet<string> = new Set()): Row {
  const lang = clip.sentence.lang;
  const refs = references(clip.sentence);
  const e = bestMatch(refs, hypothesis, lang);
  const strict = bestMatch(refs, hypothesis, lang, true);
  const t = termScore(clip.sentence.terms, hypothesis);
  const tgiven = termScore(clip.sentence.terms.filter((x) => usedTerms.has(x)), hypothesis);
  const tnot = termScore(clip.sentence.terms.filter((x) => !usedTerms.has(x)), hypothesis);
  const falseTerms = falseCorrections(listTerms, refs, hypothesis);
  return {
    engine,
    clipId: clip.id,
    category: clip.sentence.category,
    lang,
    reference: clip.sentence.text,
    hypothesis,
    seconds,
    audioSeconds: clip.durationSeconds,
    speedComparable,
    ...(extras.firstDeltaSeconds !== undefined ? { firstDeltaSeconds: extras.firstDeltaSeconds } : {}),
    ...(extras.lagSeconds !== undefined ? { lagSeconds: extras.lagSeconds } : {}),
    ...(extras.note !== undefined ? { note: extras.note } : {}),
    refWords: e.refWords,
    errors: errorCount(e),
    wer: e.refWords === 0 ? 0 : errorCount(e) / e.refWords,
    errorsStrict: errorCount(strict),
    refWordsStrict: strict.refWords,
    termTotal: t.total,
    termExact: t.exact,
    termCaseInsensitive: t.caseInsensitive,
    termGivenTotal: tgiven.total,
    termGivenExact: tgiven.exact,
    termNotGivenTotal: tnot.total,
    termNotGivenExact: tnot.exact,
    vocabularyUsedCount: usedTerms.size,
    ...(extras.retried ? { retried: true } : {}),
    falseCorrections: falseTerms.length,
    falseCorrectionTerms: falseTerms,
    sentenceExact: sentenceExact(refs, hypothesis, lang),
    empty: hypothesis.trim() === "",
  };
}

/** Optional extras a streaming runner reports with its text. */
export interface RowExtras {
  firstDeltaSeconds?: number | undefined;
  lagSeconds?: number | undefined;
  note?: string | undefined;
  retried?: boolean | undefined;
}

export interface VocabularyUse {
  /** Terms handed to the engine: the shared list. */
  given: number;
  /** Terms the engine really uses after its own limit. */
  used: number;
  /** How many of the script's answer terms were among those given / used. */
  answersGiven: number;
  answersUsed: number;
  /** How "used" was found: the tool's own limit (exact), whisper's own count (measured) or a guess (estimate). */
  basis: "exact" | "measured" | "estimate";
}

export interface EngineStatus {
  id: string;
  label: string;
  availability: { ok: true } | { ok: false; reason: string };
  /** Clips skipped because the engine does not do their language. */
  skippedLanguage: number;
  /** Languages the engine could not run (for example a missing language model), with the reason. Not a score. */
  unavailableLanguages: Partial<Record<Lang, string>>;
  speedComparable: boolean;
  vocabulary?: VocabularyUse;
  /** The terms the engine used, in the shared order (written to engines.json). */
  usedTerms: string[];
}

export interface BakeoffOutput {
  rows: Row[];
  engines: EngineStatus[];
}

export interface BakeoffOptions {
  runners: readonly Runner[];
  clips: readonly ScriptedClip[];
  /** The full sorted vocabulary; every "+" variant gets the same top 100 of it. */
  vocabulary: readonly VocabularyTerm[];
  /** The script's answer terms, for the report of how many were handed to each engine. Default: from the clips. */
  answerTerms?: ReadonlySet<string>;
  /** Only these runner ids; default all. */
  engines?: readonly string[] | undefined;
  onProgress?: (message: string) => void;
  /** Always called at the end, also after an error: stops servers the runners started. */
  shutdown?: () => Promise<void>;
}

const LANGS: Lang[] = ["en", "ar", "tr"];

/**
 * Runs each available runner over every clip, one engine at a time and one clip at a time so timings are fair.
 * Each engine first transcribes the first clip of each language once, uncounted, to warm it up. An engine that cannot
 * run a language (warm-up fails, or it says its model is missing) is reported unavailable for that language and is
 * not scored there. An error on a later clip gives an error row for that clip. Nothing unavailable gets a zero score.
 */
export async function runBakeoff(o: BakeoffOptions): Promise<BakeoffOutput> {
  try {
    return await runBakeoffInner(o);
  } finally {
    await o.shutdown?.();
  }
}

async function runBakeoffInner(o: BakeoffOptions): Promise<BakeoffOutput> {
  const rows: Row[] = [];
  const engines: EngineStatus[] = [];
  const say = o.onProgress ?? (() => {});
  const shared = sharedVocabulary(o.vocabulary);
  const listTerms = shared.map((t) => t.term);
  const answers = o.answerTerms ?? new Set(o.clips.flatMap((c) => c.sentence.terms));
  const selected = o.runners.filter((r) => !o.engines || o.engines.includes(r.id));
  for (const runner of selected) {
    const availability = await runner.available();
    const mine = o.clips.filter((c) => !runner.languages || runner.languages.includes(c.sentence.lang));
    const status: EngineStatus = { id: runner.id, label: runner.label, availability, skippedLanguage: o.clips.length - mine.length, unavailableLanguages: {}, speedComparable: runner.speedComparable !== false, usedTerms: [] };
    engines.push(status);
    // What the engine uses of the list is worked out after prepare(), because whisper measures its window there.
    const recordVocabularyUse = () => {
      if (!runner.usesVocabulary) return;
      const used = runner.vocabularyUsed ? runner.vocabularyUsed(shared) : shared.map((t) => t.term);
      status.usedTerms = used;
      status.vocabulary = { given: shared.length, used: used.length, answersGiven: shared.filter((t) => answers.has(t.term)).length, answersUsed: used.filter((t) => answers.has(t)).length, basis: runner.vocabularyBasis?.() ?? "exact" };
    };
    if (!availability.ok) {
      recordVocabularyUse();
      say(`${runner.id}: unavailable (${availability.reason})`);
      continue;
    }
    try {
      await runner.prepare?.({ vocabulary: shared });
    } catch (error) {
      const reason = `could not start: ${safeMessage(error)}`;
      status.availability = { ok: false, reason };
      recordVocabularyUse();
      say(`${runner.id}: unavailable (${reason})`);
      continue;
    }
    recordVocabularyUse();
    const vocabulary = runner.usesVocabulary ? shared : undefined;
    const usedSet = new Set(status.usedTerms);
    const options = (c: ScriptedClip) => ({ lang: c.sentence.lang, ...(vocabulary ? { vocabulary } : {}) });
    for (const lang of LANGS) {
      const group = mine.filter((c) => c.sentence.lang === lang);
      const first = group[0];
      if (!first) continue;
      say(`${runner.id} ${lang}: warming up`);
      try {
        await runner.transcribe(first, options(first));
      } catch (error) {
        const message = safeMessage(error);
        if (error instanceof UnavailableError) {
          // The engine says it cannot do this language (no model, unsupported): not a score and not an error.
          status.unavailableLanguages[lang] = message;
          say(`${runner.id} ${lang}: unavailable (${message})`);
        } else {
          // The engine was available and then failed (a server that died, a crash): that is an error on every affected
          // clip, so the run reports it and exits non-zero. It is never shown as "unavailable".
          for (const clip of group) rows.push({ ...scoreRow(runner.id, clip, "", 0, status.speedComparable, [], {}, usedSet), error: message, empty: false });
          say(`${runner.id} ${lang}: ERROR on ${group.length} clips (${message})`);
        }
        continue;
      }
      let n = 0;
      for (const clip of group) {
        n++;
        try {
          const out = TranscriptionSchema.parse(await runner.transcribe(clip, options(clip)));
          rows.push(scoreRow(runner.id, clip, out.text.trim(), out.seconds, status.speedComparable, listTerms, out, usedSet));
        } catch (error) {
          const message = safeMessage(error);
          rows.push({ ...scoreRow(runner.id, clip, "", 0, status.speedComparable, [], {}, usedSet), error: message, empty: false });
        }
        say(`${runner.id} ${lang}: ${n}/${group.length}`);
      }
    }
  }
  return { rows, engines };
}

/**
 * A failure message for the report. Engine and tool output is never copied into it: it could hold a transcript of
 * Majed's voice. Our own errors carry codes and lengths only; the message is cut to its first line, 200 characters.
 */
export function safeMessage(error: unknown): string {
  if (error instanceof ExecError) return `${error.message.split("\n")[0]}`.slice(0, 200);
  if (error instanceof Error) return error.message.split("\n")[0]!.slice(0, 200);
  return "unknown failure";
}

/** Refuses to score takes whose sentence changed since they were recorded, unless told to. Returns a warning when it lets them through. */
export function checkChangedClips(clips: readonly ScriptedClip[], allowChanged: boolean): string | undefined {
  const stale = clips.filter((c) => c.changed);
  if (stale.length === 0) return undefined;
  if (!allowChanged) throw new Error(`${stale.length} clips were recorded from a sentence that has since changed: ${stale.map((c) => c.id).join(", ")}. Re-record them (pnpm dictation:record does it) or pass --allow-changed.`);
  return `scoring ${stale.length} clips whose sentence changed since recording (--allow-changed)`;
}

/** Whether any clip failed: the run must then exit non-zero. */
export const hasErrors = (rows: readonly Row[]): boolean => rows.some((r) => r.error);
