import { z } from "zod";
import type { Lang } from "../script.ts";
import type { VocabularyTerm } from "../vocabulary.ts";

export interface Clip {
  id: string;
  /** Absolute path of a 16 kHz mono 16-bit WAV. */
  path: string;
  durationSeconds: number;
}

export type Availability = { ok: true } | { ok: false; reason: string };

export interface TranscribeOptions {
  /** The script's language, given as the hint to every engine that takes one. */
  lang: Lang;
  /** The shared top-100 list, highest priority first. Each engine applies its own limit. */
  vocabulary?: readonly VocabularyTerm[];
}

export const TranscriptionSchema = z.object({
  text: z.string(),
  /** Processing time for this clip. What it covers is stated by each runner. */
  seconds: z.number().nonnegative(),
  /** Streaming engines: seconds from the start of the audio to the first partial text. */
  firstDeltaSeconds: z.number().nonnegative().optional(),
  /** Streaming engines: seconds from the last audio chunk to the completed transcript. */
  lagSeconds: z.number().nonnegative().optional(),
  /** What the tool said about the vocabulary it was given (Apple's `vocabulary …: N terms` line): a count, never a term. */
  note: z.string().optional(),
  /** The server answered 500 once and the request was repeated: this clip's time is left out of the speed figures. */
  retried: z.boolean().optional(),
});
export type Transcription = z.infer<typeof TranscriptionSchema>;

/** Thrown by a runner when it cannot run for this language (for example a missing language model). Not a score. */
export class UnavailableError extends Error {}

/** One speech engine (or one variant of it). A new engine is one small file that returns this. */
export interface Runner {
  id: string;
  label: string;
  /** Languages the runner can be scored on; clips in other languages are skipped, not scored as errors. Default all. */
  languages?: readonly Lang[];
  /** Whether the variant is given the vocabulary. */
  usesVocabulary?: boolean;
  /** False when `seconds` is not a processing time (Apple replays audio in real time): speed cells show n/a. Default true. */
  speedComparable?: boolean;
  /** Which of the given terms this engine really uses, after its own limit. Default: all of them. */
  vocabularyUsed?(vocabulary: readonly VocabularyTerm[]): string[];
  available(): Promise<Availability>;
  /** Starts whatever the runner needs (a shared server). Throwing marks the engine unavailable. Idempotent. */
  prepare?(context: { vocabulary: readonly VocabularyTerm[] }): Promise<void>;
  /** How `vocabularyUsed` was found: "measured" with the tool itself, or an "estimate". Default "exact" (the engine takes the whole list). */
  vocabularyBasis?(): "exact" | "measured" | "estimate";
  transcribe(clip: Clip, options: TranscribeOptions): Promise<Transcription>;
}
