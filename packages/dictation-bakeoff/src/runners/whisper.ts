import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { z } from "zod";
import { homedir } from "node:os";
import { join } from "node:path";
import { exec as realExec, type Exec } from "./exec.ts";
import type { Availability, Runner } from "./types.ts";
import { whisperGlossaryPrompt, whisperGlossaryTerms, type VocabularyTerm } from "../vocabulary.ts";

export interface WhisperSettings {
  /** whisper.cpp command line tool. */
  cli: string;
  /** ggml model file (large-v3-turbo). */
  model: string;
  exec?: Exec;
  exists?: (path: string) => boolean;
}

export type WhisperVariant = "turbo" | "turbo+prompt" | "turbo-auto";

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

const RunsSchema = z.number().int().positive();

/**
 * whisper-cli prints `prompt time = X ms / N runs` on stderr: N is the number of tokens it pushed through the decoder
 * for the prompt, the prompt's own tokens plus 4 start tokens, and it stops growing at 228 (the 224-token window plus
 * those 4) because whisper.cpp keeps only the last 224 tokens of a longer prompt. (The line saying a prompt is "too long"
 * is not printed by whisper-cli on this Mac, so this is the line to read.) Returns undefined when the line is absent.
 */
export function parsePromptRuns(stderr: string): number | undefined {
  const m = /prompt time =\s*[\d.]+ ms \/\s*(\d+) runs/.exec(stderr);
  return m ? RunsSchema.parse(Number(m[1])) : undefined;
}

/** A silent 16 kHz mono 16-bit WAV, for asking whisper about a prompt without any speech to decode. */
export function silentWav(seconds: number): Buffer {
  const data = Buffer.alloc(16000 * 2 * seconds);
  const h = Buffer.alloc(44);
  h.write("RIFF", 0);
  h.writeUInt32LE(36 + data.length, 4);
  h.write("WAVEfmt ", 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(16000, 24);
  h.writeUInt32LE(32000, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write("data", 36);
  h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

export interface WhisperWindow {
  /** The most important terms whisper keeps, in the shared order. */
  terms: string[];
  basis: "measured" | "estimate";
  /** Whisper's own token count of the whole prompt, when it fits entirely (otherwise the window is what limits it). */
  promptTokens?: number;
  keep?: number;
}

/**
 * Asks whisper itself how much of the prompt it keeps. One run on a one-second silent clip with a deliberately huge
 * prompt gives the saturation point (the window), then a binary search finds how many of the most important terms stay
 * below it, one whisper-cli run per probe (a second or so, about 8 probes). Falls back to the conservative estimate,
 * labelled, if the "runs" line cannot be read. Results are cached by the prompt's hash for the run.
 */
export async function measureWhisperWindow(settings: WhisperSettings, terms: readonly VocabularyTerm[], cache: Map<string, WhisperWindow> = new Map()): Promise<WhisperWindow> {
  const run = settings.exec ?? realExec;
  const key = createHash("sha256").update(`${settings.model}\n${whisperGlossaryPrompt(terms)}`).digest("hex");
  const cached = cache.get(key);
  if (cached) return cached;
  const estimate = (): WhisperWindow => ({ terms: whisperGlossaryTerms(terms), basis: "estimate" });
  const dir = await mkdtemp(join(tmpdir(), "bakeoff-whisper-"));
  try {
    const wav = join(dir, "silence.wav");
    await writeFile(wav, silentWav(1));
    const probes = new Map<string, number | undefined>();
    const probe = async (prompt: string) => {
      const hash = createHash("sha256").update(prompt).digest("hex");
      if (!probes.has(hash)) {
        const { stderr } = await run(settings.cli, ["-m", settings.model, "-f", wav, "-l", "en", "-nt", "-t", "8", "-nf", "--prompt", prompt]);
        probes.set(hash, parsePromptRuns(stderr));
      }
      return probes.get(hash);
    };
    const cap = await probe(`Glossary: ${Array.from({ length: 400 }, (_, i) => `word${i}`).join(", ")}.`);
    const few = await probe("Glossary: alpha, beta, gamma, delta, epsilon.");
    if (cap === undefined || few === undefined || few >= cap) {
      const window = estimate();
      cache.set(key, window);
      return window;
    }
    const prompts = (k: number) => whisperGlossaryPrompt(terms.slice(0, k));
    const runsAll = await probe(prompts(terms.length));
    let window: WhisperWindow;
    if (runsAll === undefined) window = estimate();
    else if (runsAll < cap) window = { terms: terms.map((t) => t.term), basis: "measured", promptTokens: runsAll - 4, keep: cap - 4 };
    else {
      let lo = 0;
      let hi = terms.length - 1;
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        const runs = await probe(prompts(mid));
        if (runs === undefined) throw new Error("no runs line");
        if (runs >= cap) hi = mid - 1;
        else lo = mid;
      }
      window = { terms: terms.slice(0, lo).map((t) => t.term), basis: "measured", keep: cap - 4 };
    }
    cache.set(key, window);
    return window;
  } catch {
    return estimate();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const LABELS: Record<WhisperVariant, string> = {
  turbo: "Whisper large-v3-turbo",
  "turbo+prompt": "Whisper large-v3-turbo + glossary prompt",
  "turbo-auto": "Whisper large-v3-turbo, language auto-detected",
};

/**
 * Whisper large-v3-turbo through whisper-cli. The language hint is the script's language, except `turbo-auto`, which
 * passes `-l auto` like the phone path. The prompt variant gets `Glossary: a, b, c.` within 120 estimated tokens.
 * Seconds = inference only (model load excluded) when whisper reports it, else wall time.
 */
export function whisperRunner(settings: WhisperSettings, variant: WhisperVariant): Runner {
  const run = settings.exec ?? realExec;
  const exists = settings.exists ?? existsSync;
  const withPrompt = variant === "turbo+prompt";
  const cache = new Map<string, WhisperWindow>();
  let window: WhisperWindow | undefined;
  return {
    id: variant === "turbo" ? "whisper-turbo" : variant === "turbo+prompt" ? "whisper-turbo+prompt" : "whisper-turbo-auto",
    label: LABELS[variant],
    usesVocabulary: withPrompt,
    vocabularyUsed: (vocabulary) => window?.terms ?? whisperGlossaryTerms(vocabulary),
    vocabularyBasis: () => window?.basis ?? "estimate",
    async prepare({ vocabulary }) {
      if (withPrompt && exists(settings.model)) window = await measureWhisperWindow(settings, vocabulary, cache);
    },
    async available(): Promise<Availability> {
      if (!exists(settings.model)) return { ok: false, reason: `model file not found: ${settings.model}` };
      try {
        await run(settings.cli, ["--help"], 15_000);
      } catch (error) {
        // whisper-cli prints help and may exit non-zero; only a missing binary is a real failure.
        if (/ENOENT/.test(String(error)) || (error as { code?: unknown }).code === "ENOENT") return { ok: false, reason: `${settings.cli} is not installed` };
      }
      return { ok: true };
    },
    async transcribe(clip, { lang, vocabulary }) {
      const args = ["-m", settings.model, "-f", clip.path, "-l", variant === "turbo-auto" ? "auto" : lang, "-nt", "-t", "8"];
      if (withPrompt) {
        const prompt = whisperGlossaryPrompt(vocabulary ?? []);
        if (prompt) args.push("--prompt", prompt);
      }
      const started = performance.now();
      const { stdout, stderr } = await run(settings.cli, args);
      const wall = (performance.now() - started) / 1000;
      return { text: stdout.replace(/\s+/g, " ").trim(), seconds: parseWhisperSeconds(stderr) ?? wall };
    },
  };
}
