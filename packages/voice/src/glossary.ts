/**
 * The Whisper prompt for the phone and live-talk paths: the top terms of `<dataDir>/vocabulary.json`, as a glossary.
 * The file is read again only when its modification time or size changes. A missing file means no prompt; an invalid
 * one means no prompt and one logged code. A glossary problem never fails a transcription. Nothing from the file, and
 * never the prompt, is logged.
 */
import { stat } from "node:fs/promises";
import type { Logger } from "@assistant/mcp-server";
import { readVocabulary, topTerms } from "./vocabulary.js";
import { whisperPrompt } from "./whisper-prompt.js";

export const GLOSSARY_TERMS = 100;

export type Glossary = () => Promise<string | undefined>;

export function createGlossary(options: { file: string; log?: Pick<Logger, "warn">; terms?: number }): Glossary {
  let cached: { mtimeMs: number; size: number; prompt: string | undefined } | undefined;
  let lastCode: string | undefined;
  const fail = (code: string): undefined => {
    if (code !== lastCode) options.log?.warn("vocabulary glossary not used", { code });
    lastCode = code;
    return undefined;
  };
  return async () => {
    let info;
    try {
      info = await stat(options.file);
    } catch (error) {
      cached = undefined;
      const code = (error as NodeJS.ErrnoException).code;
      // A file that is not there yet is normal (the brain writes it a moment after start): no prompt, nothing to log.
      if (code === "ENOENT") return undefined;
      return fail(`VOCABULARY_${typeof code === "string" && /^[A-Z0-9_]{2,30}$/.test(code) ? code : "UNREADABLE"}`);
    }
    if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) return cached.prompt;
    try {
      const vocabulary = await readVocabulary(options.file);
      const prompt = whisperPrompt(topTerms(vocabulary, options.terms ?? GLOSSARY_TERMS).map((t) => t.term));
      cached = { mtimeMs: info.mtimeMs, size: info.size, prompt };
      lastCode = undefined;
      return prompt;
    } catch {
      cached = { mtimeMs: info.mtimeMs, size: info.size, prompt: undefined };
      return fail("VOCABULARY_INVALID");
    }
  };
}
