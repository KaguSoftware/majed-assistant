import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { VoiceConfig } from "./config.js";
import { LanguageSchema, type Language } from "./language.js";
import type { Run } from "./run.js";

export const MAX_AUDIO_BYTES = 10 * 1024 * 1024;
export const MAX_AUDIO_SECONDS = 120;
/** 16 kHz, 16-bit mono WAV, plus a 44-byte header. */
const MAX_WAV_BYTES = MAX_AUDIO_SECONDS * 16_000 * 2 + 44;

/**
 * ffmpeg would otherwise guess the upload's format itself, including playlists and formats that open other
 * files or URLs. It may only read the uploaded file, and only as one of the containers the route accepts:
 * mov (m4a, mp4), matroska (webm) and wav.
 */
export const FFMPEG_INPUT_LIMITS = ["-protocol_whitelist", "file", "-format_whitelist", "mov,matroska,wav"] as const;

export class VoiceError extends Error {
  constructor(
    readonly code: "too_long" | "unsupported_language" | "bad_audio" | "no_speech" | "engine_failed",
    message: string,
  ) {
    super(message);
  }
}

const WhisperJsonSchema = z.object({
  result: z.object({ language: z.string() }),
  transcription: z.array(z.object({ text: z.string(), offsets: z.object({ to: z.number() }).optional() })),
});

export interface Transcript {
  text: string;
  language: Language;
  durationMs: number;
}

export type Transcriber = (audio: Uint8Array, hint?: Language) => Promise<Transcript>;

/** whisper.cpp on the Metal GPU. ffmpeg first turns any upload into the 16 kHz mono WAV it needs. */
export function createTranscriber(config: VoiceConfig, run: Run): Transcriber {
  return async (audio, hint) => {
    if (audio.byteLength === 0) throw new VoiceError("bad_audio", "The audio is empty.");
    const dir = await mkdtemp(join(tmpdir(), "voice-in-"));
    try {
      const input = join(dir, "in");
      const wav = join(dir, "in.wav");
      await writeFile(input, audio);
      try {
        await run(config.ffmpeg, ["-v", "error", "-y", ...FFMPEG_INPUT_LIMITS, "-i", input, "-t", String(MAX_AUDIO_SECONDS + 1), "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", wav]);
      } catch {
        throw new VoiceError("bad_audio", "That audio could not be read.");
      }
      if ((await stat(wav)).size > MAX_WAV_BYTES) throw new VoiceError("too_long", `Audio is longer than ${MAX_AUDIO_SECONDS} seconds.`);
      const base = join(dir, "out");
      try {
        await run(config.whisperCli, ["-m", config.model, "-f", wav, "-l", hint ?? "auto", "-oj", "-of", base, "-np"]);
      } catch {
        throw new VoiceError("engine_failed", "Whisper failed to run.");
      }
      const parsed = WhisperJsonSchema.safeParse(JSON.parse(await readFile(`${base}.json`, "utf8")));
      if (!parsed.success) throw new VoiceError("engine_failed", "Whisper returned something unexpected.");
      const language = LanguageSchema.safeParse(parsed.data.result.language);
      if (!language.success) throw new VoiceError("unsupported_language", `Detected language "${parsed.data.result.language}" is not English, Arabic or Turkish.`);
      const text = parsed.data.transcription.map((s) => s.text).join(" ").replace(/\s+/g, " ").trim();
      if (!text) throw new VoiceError("no_speech", "No speech was found.");
      const durationMs = parsed.data.transcription.at(-1)?.offsets?.to ?? 0;
      return { text, language: language.data, durationMs };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };
}
