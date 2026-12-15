import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { VoiceConfig } from "./config.js";
import { LanguageSchema, type Language } from "./language.js";
import type { Run } from "./run.js";
import { StepTimer } from "./timing.js";
import type { WhisperEngine } from "./whisper-server.js";
import { isPromptEcho, sanitizePrompt } from "./whisper-prompt.js";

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

export type Transcriber = (audio: Uint8Array, hint?: Language, timer?: StepTimer, prompt?: string) => Promise<Transcript>;

/**
 * whisper.cpp on the Metal GPU. ffmpeg first turns any upload into the 16 kHz mono WAV it needs. With an `engine`
 * (whisper-server) the model stays loaded between questions; if it cannot run, the command line is used instead.
 */
export function createTranscriber(config: VoiceConfig, run: Run, engine?: WhisperEngine): Transcriber {
  return async (audio, hint, timer = new StepTimer(), prompt) => {
    if (audio.byteLength === 0) throw new VoiceError("bad_audio", "The audio is empty.");
    const dir = await mkdtemp(join(tmpdir(), "voice-in-"));
    try {
      const input = join(dir, "in");
      const wav = join(dir, "in.wav");
      await writeFile(input, audio);
      try {
        await timer.time("convert", () => run(config.ffmpeg, ["-v", "error", "-y", ...FFMPEG_INPUT_LIMITS, "-i", input, "-t", String(MAX_AUDIO_SECONDS + 1), "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", wav]));
      } catch {
        throw new VoiceError("bad_audio", "That audio could not be read.");
      }
      if ((await stat(wav)).size > MAX_WAV_BYTES) throw new VoiceError("too_long", `Audio is longer than ${MAX_AUDIO_SECONDS} seconds.`);
      // The prompt is English glossary terms (nothing checks the script). It is sent when the clip is marked English or has
      // no language mark (auto-detect, decided 15 Dec); never when it is marked Arabic or Turkish, where it could pull Whisper
      // toward English.
      // Whatever the caller passes is cleaned and capped here, so a raw string cannot break the argv or the form.
      // Accepted limits: a clip over 30 s is cut into windows and later ones lose the glossary, and the prompt shows in `ps` while whisper-cli runs.
      const usable = hint === "en" || hint === undefined ? sanitizePrompt(prompt) : undefined;
      const heard = await timer.time("whisper", () => runWhisper(config, run, engine, wav, join(dir, "out"), hint, usable));
      const language = LanguageSchema.safeParse(heard.language);
      if (!language.success) throw new VoiceError("unsupported_language", `Detected language "${heard.language}" is not English, Arabic or Turkish.`);
      const text = heard.text.replace(/\s+/g, " ").trim();
      if (!text) throw new VoiceError("no_speech", "No speech was found.");
      // On a short or silent clip Whisper can answer with the prompt itself: that is no speech.
      // Accepted: on the auto path a real utterance made only of two or more glossary terms, in the prompt's order, is dropped as an echo too (live talk then hears an empty transcript).
      // Accepted: an echo followed by other words is not caught.
      if (usable && isPromptEcho(text, usable)) throw new VoiceError("no_speech", "No speech was found.");
      return { text, language: language.data, durationMs: heard.durationMs };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };
}

interface Heard {
  language: string;
  text: string;
  durationMs: number;
}

async function runWhisper(config: VoiceConfig, run: Run, engine: WhisperEngine | undefined, wav: string, base: string, hint: Language | undefined, usable: string | undefined): Promise<Heard> {
  if (engine) {
    try {
      return await engine.infer(wav, hint ?? "auto", usable);
    } catch {
      // The server is not installed or would not start: use a fresh whisper-cli process, as before.
    }
  }
  try {
    await run(config.whisperCli, ["-m", config.model, "-f", wav, "-l", hint ?? "auto", "-oj", "-of", base, "-np", ...(usable ? ["--prompt", usable] : [])]);
  } catch {
    throw new VoiceError("engine_failed", "Whisper failed to run.");
  }
  const parsed = WhisperJsonSchema.safeParse(JSON.parse(await readFile(`${base}.json`, "utf8")));
  if (!parsed.success) throw new VoiceError("engine_failed", "Whisper returned something unexpected.");
  return {
    language: parsed.data.result.language,
    text: parsed.data.transcription.map((s) => s.text).join(" "),
    durationMs: parsed.data.transcription.at(-1)?.offsets?.to ?? 0,
  };
}
