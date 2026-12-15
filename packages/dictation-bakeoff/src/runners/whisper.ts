import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { exec as realExec, type Exec } from "./exec.ts";
import type { Availability, Runner } from "./types.ts";
import { vocabularyPrompt } from "../vocabulary.ts";

export interface WhisperSettings {
  /** whisper.cpp command line tool. */
  cli: string;
  /** ggml model file (large-v3-turbo). */
  model: string;
  exec?: Exec;
  exists?: (path: string) => boolean;
}

/** Candidate model files, first existing wins: WHISPER_MODEL, this checkout's data/, the main clone's data/, ~/.assistant. */
export function defaultWhisperModel(root: string, env: NodeJS.ProcessEnv = process.env, exists: (p: string) => boolean = existsSync): string {
  const file = "ggml-large-v3-turbo.bin";
  const candidates = [env.WHISPER_MODEL, join(root, "data", "models", file), join(homedir(), "Developer", "repos", "majed-assistant", "data", "models", file), join(homedir(), ".assistant", "models", file)].filter((c): c is string => !!c);
  return candidates.find((c) => exists(c)) ?? candidates[0]!;
}

/**
 * whisper.cpp's total time minus its model load time from the timings it prints on stderr, in seconds; undefined when
 * the lines are missing. whisper-cli loads the model on every call, which a warm engine does not pay.
 */
export function parseWhisperSeconds(stderr: string): number | undefined {
  const total = /total time\s*=\s*([\d.]+)\s*ms/.exec(stderr);
  const load = /load time\s*=\s*([\d.]+)\s*ms/.exec(stderr);
  if (!total) return undefined;
  return (Number(total[1]) - (load ? Number(load[1]) : 0)) / 1000;
}

/** Whisper large-v3-turbo through whisper-cli. Seconds = inference only (model load excluded) when whisper reports it, else wall time. */
export function whisperRunner(settings: WhisperSettings, withPrompt: boolean): Runner {
  const run = settings.exec ?? realExec;
  const exists = settings.exists ?? existsSync;
  return {
    id: withPrompt ? "whisper-turbo+prompt" : "whisper-turbo",
    label: withPrompt ? "Whisper large-v3-turbo + prompt" : "Whisper large-v3-turbo",
    usesVocabulary: withPrompt,
    async available(): Promise<Availability> {
      if (!exists(settings.model)) return { ok: false, reason: `model file not found: ${settings.model}` };
      try {
        await run(settings.cli, ["--help"], 15_000);
      } catch (error) {
        // whisper-cli prints help and may exit non-zero; only a missing binary is a real failure.
        if (/ENOENT/.test(String(error))) return { ok: false, reason: `${settings.cli} is not installed` };
      }
      return { ok: true };
    },
    async transcribe(clip, { lang, vocabulary }) {
      const args = ["-m", settings.model, "-f", clip.path, "-l", lang, "-nt", "-t", "8"];
      if (withPrompt) {
        const prompt = vocabularyPrompt(vocabulary ?? []);
        if (prompt) args.push("--prompt", prompt);
      }
      const started = performance.now();
      const { stdout, stderr } = await run(settings.cli, args);
      const wall = (performance.now() - started) / 1000;
      return { text: stdout.replace(/\s+/g, " ").trim(), seconds: parseWhisperSeconds(stderr) ?? wall };
    },
  };
}
