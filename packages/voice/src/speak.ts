import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { VoiceConfig } from "./config.js";
import { detectReplyLanguage, type Language } from "./language.js";
import type { Run } from "./run.js";
import { StepTimer } from "./timing.js";
import { VoiceError } from "./transcribe.js";
import { pickVoice, readInstalledVoices, type InstalledVoice } from "./voices.js";

export interface Speech {
  audio: Uint8Array;
  language: Language;
}
export type Synthesizer = (text: string, language?: Language, timer?: StepTimer) => Promise<Speech>;

const VOICE_LIST_TTL_MS = 60_000;

/** `say` renders the reply (text goes in on stdin, never as an argument), then ffmpeg makes an AAC .m4a any phone plays. */
export function createSynthesizer(config: VoiceConfig, run: Run, now: () => number = Date.now): Synthesizer {
  let cached: { voices: InstalledVoice[]; at: number } | undefined;
  /** The voices installed right now, read again every minute so a voice downloaded later is picked up without a restart. */
  async function installed(): Promise<InstalledVoice[]> {
    if (cached && now() - cached.at < VOICE_LIST_TTL_MS) return cached.voices;
    const voices = await readInstalledVoices(run);
    // A failed read is not cached, so the next reply tries again.
    if (voices.length > 0) cached = { voices, at: now() };
    return voices;
  }

  return async (text, requested, timer = new StepTimer()) => {
    const language = requested ?? detectReplyLanguage(text);
    const dir = await mkdtemp(join(tmpdir(), "voice-out-"));
    try {
      const aiff = join(dir, "reply.aiff");
      const m4a = join(dir, "reply.m4a");
      try {
        // Premium, then Enhanced, then the basic voice. If the chosen voice is not installed at all, say uses the system voice.
        const list = await installed();
        const voice = pickVoice(list, config.voices[language], language);
        await timer.time("say", () => run("say", [...(voice ? ["-v", voice.name] : []), "-o", aiff, "-f", "-"], { stdin: text }));
        await timer.time("encode", () => run(config.ffmpeg, ["-v", "error", "-y", "-i", aiff, "-c:a", "aac", "-b:a", "64k", m4a]));
      } catch {
        throw new VoiceError("engine_failed", "The voice could not be rendered.");
      }
      return { audio: new Uint8Array(await readFile(m4a)), language };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };
}
