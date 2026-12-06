import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { VoiceConfig } from "./config.js";
import { VOICES, detectReplyLanguage, type Language } from "./language.js";
import type { Run } from "./run.js";
import { VoiceError } from "./transcribe.js";

export interface Speech {
  audio: Uint8Array;
  language: Language;
}
export type Synthesizer = (text: string, language?: Language) => Promise<Speech>;

/** `say` renders the reply (text goes in on stdin, never as an argument), then ffmpeg makes an AAC .m4a any phone plays. */
export function createSynthesizer(config: VoiceConfig, run: Run): Synthesizer {
  return async (text, requested) => {
    const language = requested ?? detectReplyLanguage(text);
    const dir = await mkdtemp(join(tmpdir(), "voice-out-"));
    try {
      const aiff = join(dir, "reply.aiff");
      const m4a = join(dir, "reply.m4a");
      try {
        await run("say", ["-v", VOICES[language], "-o", aiff, "-f", "-"], { stdin: text });
        await run(config.ffmpeg, ["-v", "error", "-y", "-i", aiff, "-c:a", "aac", "-b:a", "64k", m4a]);
      } catch {
        throw new VoiceError("engine_failed", "The voice could not be rendered.");
      }
      return { audio: new Uint8Array(await readFile(m4a)), language };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };
}
