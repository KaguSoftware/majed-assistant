import { exec as realExec, type Exec } from "./exec.ts";
import { CliResultSchema, MLX_MODELS, OFFLINE_ENV, mlxAvailable, mlxBin, type MlxServer, type MlxSettings } from "./mlx-server.ts";
import type { Runner } from "./types.ts";
import { cleanVocabularyTerm } from "../vocabulary.ts";
import type { Lang } from "../script.ts";

/** Qwen3-ASR takes the language as a name. */
export const QWEN_LANGUAGE: Record<Lang, string> = { en: "English", ar: "Arabic", tr: "Turkish" };

/** `qwen3-asr`: the warm server, no vocabulary (the server cannot pass it). */
export function qwen3Runner(settings: MlxSettings, server: MlxServer): Runner {
  return {
    id: "qwen3-asr",
    label: "Qwen3-ASR 1.7B (warm server)",
    available: async () => mlxAvailable(settings, MLX_MODELS.qwen3, "server"),
    prepare: async () => void (await server.start()),
    async transcribe(clip, { lang }) {
      const started = performance.now();
      const r = await server.transcribe(MLX_MODELS.qwen3, QWEN_LANGUAGE[lang], clip.path);
      return { text: r.text, seconds: (performance.now() - started) / 1000, ...(r.retried ? { retried: true } : {}) };
    },
  };
}

export type QwenVocabMode = "hotwords" | "system_prompt";

/**
 * The gen-kwargs argument for the CLI: one JSON string, one argv element. `--context` is silently ignored by Qwen3, so
 * the list goes through `hotwords` (a JSON list: a string would be iterated per character) or `system_prompt`. The
 * terms are untrusted data, so each is cleaned (control characters out, 60 characters at most).
 */
export function qwenGenKwargs(mode: QwenVocabMode, terms: readonly string[]): string {
  const clean = terms.map(cleanVocabularyTerm).filter(Boolean);
  return JSON.stringify(mode === "hotwords" ? { hotwords: clean } : { system_prompt: clean.join(", ") });
}

export function parseCliJson(stdout: string): string {
  const trimmed = stdout.trim();
  const candidates = [trimmed, ...trimmed.split("\n").reverse().filter((l) => l.startsWith("{"))];
  for (const c of candidates) {
    try {
      return CliResultSchema.parse(JSON.parse(c)).text.trim();
    } catch {}
  }
  throw new Error(`mlx_audio.stt.generate printed no JSON result (${trimmed.length} chars)`);
}

/**
 * `qwen3-asr+vocab` (hotwords) and `qwen3-asr+vocab-prompt` (system_prompt): the cold command line, because the server
 * cannot pass vocabulary to Qwen3. The seconds include loading the model each time, so they are not comparable.
 */
export function qwen3VocabRunner(settings: MlxSettings, mode: QwenVocabMode, deps: { exec?: Exec } = {}): Runner {
  const run = deps.exec ?? realExec;
  return {
    id: mode === "hotwords" ? "qwen3-asr+vocab" : "qwen3-asr+vocab-prompt",
    label: mode === "hotwords" ? "Qwen3-ASR 1.7B + hotwords (cold CLI)" : "Qwen3-ASR 1.7B + system prompt (cold CLI)",
    usesVocabulary: true,
    speedComparable: false,
    vocabularyUsed: (vocabulary) => vocabulary.map((t) => cleanVocabularyTerm(t.term)).filter(Boolean),
    available: async () => mlxAvailable(settings, MLX_MODELS.qwen3, "cli"),
    async transcribe(clip, { lang, vocabulary }) {
      const args = ["--model", MLX_MODELS.qwen3, "--audio", clip.path, "--output-path", "-", "--format", "json", "--language", QWEN_LANGUAGE[lang]];
      if (vocabulary?.length) args.push("--gen-kwargs", qwenGenKwargs(mode, vocabulary.map((t) => t.term)));
      const started = performance.now();
      const { stdout } = await run(mlxBin(settings, "mlx_audio.stt.generate"), args, 180_000, OFFLINE_ENV);
      return { text: parseCliJson(stdout), seconds: (performance.now() - started) / 1000 };
    },
  };
}
