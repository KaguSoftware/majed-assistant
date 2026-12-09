import type { HostServices } from "@assistant/mcp-server";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { DEFAULT_VOICES } from "./voices.js";

/** Who may use voice. Only Majed unless VOICE_ACCESS=admin opens it to every Kagu OS admin, since uploads run ffmpeg on this Mac. */
export const VoiceAccessSchema = z.enum(["admin", "owner"]);

export const VoiceConfigSchema = z.object({
  access: VoiceAccessSchema.default("owner"),
  whisperCli: z.string().min(1).default("whisper-cli"),
  ffmpeg: z.string().min(1).default("ffmpeg"),
  model: z.string().min(1),
  /** whisper.cpp's server, kept running so the model stays loaded between questions. The command line is the fallback if it will not start. */
  whisperServer: z.string().min(1).default("whisper-server"),
  /** The voice for each language. The Premium version is used if it is downloaded, then Enhanced, then the basic one. */
  voices: z.object({ en: z.string().min(1), ar: z.string().min(1), tr: z.string().min(1) }),
});
export type VoiceConfig = z.infer<typeof VoiceConfigSchema>;

export const DEFAULT_MODEL_FILE = "ggml-large-v3-turbo.bin";

/** Reads the voice settings by env var name. A bad value throws, so a typo in VOICE_ACCESS never silently opens access. */
export function loadVoiceConfig(host: Pick<HostServices, "env" | "dataDir">): VoiceConfig {
  return VoiceConfigSchema.parse({
    access: host.env("VOICE_ACCESS") || undefined,
    whisperCli: host.env("WHISPER_CLI") || undefined,
    ffmpeg: host.env("FFMPEG") || undefined,
    whisperServer: host.env("WHISPER_SERVER") || undefined,
    voices: loadVoiceNames((name) => host.env(name)),
    model: host.env("WHISPER_MODEL") || join(host.dataDir ?? join(homedir(), ".assistant"), "models", DEFAULT_MODEL_FILE),
  });
}

/** The voice for each language from VOICE_EN, VOICE_AR and VOICE_TR, with the defaults. The live voice worker reads the same settings. */
export function loadVoiceNames(env: (name: string) => string | undefined): VoiceConfig["voices"] {
  return { en: env("VOICE_EN") || DEFAULT_VOICES.en, ar: env("VOICE_AR") || DEFAULT_VOICES.ar, tr: env("VOICE_TR") || DEFAULT_VOICES.tr };
}
