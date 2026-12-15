import { join } from "node:path";
import { appleRunner } from "./apple.ts";
import { cohereRunner } from "./cohere.ts";
import { DEFAULT_MLX_VENV, MlxServer, type MlxSettings } from "./mlx-server.ts";
import { nemotronRunner, nemotronStreamRunner } from "./nemotron.ts";
import { qwen3Runner, qwen3VocabRunner } from "./qwen3.ts";
import type { Runner } from "./types.ts";
import { defaultWhisperModel, whisperRunner } from "./whisper.ts";

export interface RunnerSettings {
  root: string;
  whisperCli?: string;
  whisperModel?: string;
  helper?: string;
  /** The mlx-audio Python environment. Default ~/.local/share/habibi-speech/venv, or MLX_AUDIO_VENV. */
  mlxVenv?: string;
  /** Where the mlx server's pid file goes (the results folder), so a later run can reap an orphan. */
  stateDir?: string;
}

export interface RunnerSet {
  runners: Runner[];
  /** Stops the shared mlx_audio server (if one was started). Safe to call more than once. */
  shutdown(): Promise<void>;
}

/**
 * Every runner, in table order, with the one shared mlx_audio server the server-based ones use. Each engine is one
 * small file in this folder and one line here.
 */
export function createRunnerSet(s: RunnerSettings): RunnerSet {
  const whisper = { cli: s.whisperCli ?? process.env.WHISPER_CLI ?? "whisper-cli", model: s.whisperModel ?? defaultWhisperModel(s.root) };
  const apple = { helper: s.helper ?? process.env.DICTATION_HELPER ?? join(s.root, "packages", "voice", "helper", ".build", "release", "push-to-talk") };
  const mlx: MlxSettings = { venv: s.mlxVenv ?? process.env.MLX_AUDIO_VENV ?? DEFAULT_MLX_VENV, ...(s.stateDir ? { stateDir: s.stateDir } : {}) };
  const server = new MlxServer(mlx, 320);
  return {
    runners: [
      whisperRunner(whisper, "turbo"),
      whisperRunner(whisper, "turbo+prompt"),
      whisperRunner(whisper, "turbo-auto"),
      appleRunner(apple, false),
      appleRunner(apple, true),
      qwen3Runner(mlx, server),
      qwen3VocabRunner(mlx, "hotwords"),
      qwen3VocabRunner(mlx, "system_prompt"),
      nemotronRunner(mlx, server),
      nemotronStreamRunner(mlx, server),
      cohereRunner(mlx, server),
    ],
    shutdown: () => server.stop(),
  };
}

/** The runners alone (for their ids). */
export const allRunners = (s: RunnerSettings): Runner[] => createRunnerSet(s).runners;
