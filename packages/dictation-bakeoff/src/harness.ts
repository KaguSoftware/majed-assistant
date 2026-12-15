import { existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { Manifest } from "./manifest.ts";
import type { Clip, Runner } from "./runners/types.ts";
import { TranscriptionSchema } from "./runners/types.ts";
import { errorCount, termScore, wordErrors } from "./scoring.ts";
import { CategorySchema, LangSchema, type Category, type Script, type Sentence } from "./script.ts";
import type { VocabularyTerm } from "./vocabulary.ts";

export interface ScriptedClip extends Clip {
  sentence: Sentence;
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
  refWords: z.number().int().nonnegative(),
  errors: z.number().int().nonnegative(),
  wer: z.number().nonnegative(),
  termTotal: z.number().int().nonnegative(),
  termExact: z.number().int().nonnegative(),
  termCaseInsensitive: z.number().int().nonnegative(),
  empty: z.boolean(),
  /** Set when the engine threw: the clip is excluded from scores and counted as an error. */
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
    clips.push({ id: sentence.id, path: join(dir, entry.file), durationSeconds: entry.durationSeconds ?? 0, sentence });
  }
  return clips;
}

export interface Filters {
  category?: Category | undefined;
  limit?: number | undefined;
}

export function filterClips(clips: readonly ScriptedClip[], f: Filters): ScriptedClip[] {
  const picked = f.category ? clips.filter((c) => c.sentence.category === f.category) : [...clips];
  return f.limit !== undefined ? picked.slice(0, f.limit) : picked;
}

export function scoreRow(engine: string, clip: ScriptedClip, hypothesis: string, seconds: number): Row {
  const e = wordErrors(clip.sentence.text, hypothesis, clip.sentence.lang);
  const t = termScore(clip.sentence.terms, hypothesis);
  return {
    engine,
    clipId: clip.id,
    category: clip.sentence.category,
    lang: clip.sentence.lang,
    reference: clip.sentence.text,
    hypothesis,
    seconds,
    audioSeconds: clip.durationSeconds,
    refWords: e.refWords,
    errors: errorCount(e),
    wer: e.refWords === 0 ? 0 : errorCount(e) / e.refWords,
    termTotal: t.total,
    termExact: t.exact,
    termCaseInsensitive: t.caseInsensitive,
    empty: hypothesis.trim() === "",
  };
}

export interface EngineStatus {
  id: string;
  label: string;
  availability: { ok: true } | { ok: false; reason: string };
  /** Clips skipped because the engine does not do their language. */
  skippedLanguage: number;
}

export interface BakeoffOutput {
  rows: Row[];
  engines: EngineStatus[];
}

export interface BakeoffOptions {
  runners: readonly Runner[];
  clips: readonly ScriptedClip[];
  vocabulary: readonly VocabularyTerm[];
  /** Only these runner ids; default all. */
  engines?: readonly string[] | undefined;
  onProgress?: (message: string) => void;
}

/**
 * Runs each available runner over every clip, one engine at a time and one clip at a time so timings are fair.
 * Each engine first transcribes the first clip once, uncounted, to warm it up. An engine that throws on a clip gets
 * an error row for that clip; it never gets a score of zero. Unavailable engines are reported, not run.
 */
export async function runBakeoff(o: BakeoffOptions): Promise<BakeoffOutput> {
  const rows: Row[] = [];
  const engines: EngineStatus[] = [];
  const say = o.onProgress ?? (() => {});
  const selected = o.runners.filter((r) => !o.engines || o.engines.includes(r.id));
  for (const runner of selected) {
    const availability = await runner.available();
    const mine = o.clips.filter((c) => !runner.languages || runner.languages.includes(c.sentence.lang));
    engines.push({ id: runner.id, label: runner.label, availability, skippedLanguage: o.clips.length - mine.length });
    if (!availability.ok) {
      say(`${runner.id}: unavailable (${availability.reason})`);
      continue;
    }
    const first = mine[0];
    if (!first) continue;
    const vocabulary = runner.usesVocabulary ? o.vocabulary : undefined;
    const options = (c: ScriptedClip) => ({ lang: c.sentence.lang, ...(vocabulary ? { vocabulary } : {}) });
    say(`${runner.id}: warming up`);
    try {
      await runner.transcribe(first, options(first));
    } catch (error) {
      // An engine that cannot even run its warm-up clip is reported as unavailable instead of failing every clip.
      const reason = `warm-up failed: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`;
      engines[engines.length - 1] = { id: runner.id, label: runner.label, availability: { ok: false, reason }, skippedLanguage: o.clips.length - mine.length };
      say(`${runner.id}: unavailable (${reason})`);
      continue;
    }
    let n = 0;
    for (const clip of mine) {
      n++;
      try {
        const out = TranscriptionSchema.parse(await runner.transcribe(clip, options(clip)));
        rows.push(scoreRow(runner.id, clip, out.text.trim(), out.seconds));
      } catch (error) {
        const message = error instanceof Error ? error.message.split("\n")[0]! : String(error);
        rows.push({ ...scoreRow(runner.id, clip, "", 0), error: message, empty: false });
      }
      say(`${runner.id}: ${n}/${mine.length}`);
    }
  }
  return { rows, engines };
}
