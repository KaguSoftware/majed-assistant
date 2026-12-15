import { tmpdir } from "node:os";
import { join } from "node:path";
import { appleRunner } from "./apple.ts";
import type { Runner } from "./types.ts";
import { defaultWhisperModel, whisperRunner } from "./whisper.ts";

export interface RunnerSettings {
  root: string;
  whisperCli?: string;
  whisperModel?: string;
  helper?: string;
  appleStringsFlag?: string;
}

/**
 * Every runner, in table order. The MLX engines (Qwen3-ASR, Nemotron, Granite, Cohere) each add one file in this
 * folder and one line here.
 */
export function allRunners(s: RunnerSettings): Runner[] {
  const whisper = { cli: s.whisperCli ?? process.env.WHISPER_CLI ?? "whisper-cli", model: s.whisperModel ?? defaultWhisperModel(s.root) };
  const apple = { helper: s.helper ?? process.env.DICTATION_HELPER ?? join(s.root, "packages", "voice", "helper", ".build", "release", "push-to-talk"), stringsFlag: s.appleStringsFlag ?? process.env.APPLE_STRINGS_FLAG, tempDir: tmpdir() };
  return [whisperRunner(whisper, false), whisperRunner(whisper, true), appleRunner(apple, false), appleRunner(apple, true)];
}
