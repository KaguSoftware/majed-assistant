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

/** The most terms taken from the file. Whisper's token budget (150, the reviewed maximum) usually cuts the list well before this. */
export const GLOSSARY_TERMS = 100;
export const GLOSSARY_BUDGET = 150;
/** A vocabulary file is a few KB; one over this is not read. */
export const MAX_VOCABULARY_BYTES = 1024 * 1024;

export type Glossary = () => Promise<string | undefined>;

export function createGlossary(options: { file: string; log?: Pick<Logger, "warn">; terms?: number }): Glossary {
  let cached: { key: string; prompt: string | undefined } | undefined;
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
      // A file that is not there yet is normal (the brain writes it a moment after start): no prompt, one logged code per change.
      if (code === "ENOENT") return fail("VOCABULARY_MISSING");
      return fail(`VOCABULARY_${typeof code === "string" && /^[A-Z0-9_]{2,30}$/.test(code) ? code : "UNREADABLE"}`);
    }
    // The key is the file's identity, so a file swapped in with the same size and modification time is still noticed.
    const key = `${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
    if (cached?.key === key) return cached.prompt;
    if (info.size > MAX_VOCABULARY_BYTES) {
      cached = { key, prompt: undefined };
      return fail("VOCABULARY_TOO_LARGE");
    }
    try {
      const vocabulary = await readVocabulary(options.file);
      const prompt = whisperPrompt(topTerms(vocabulary, options.terms ?? GLOSSARY_TERMS).map((t) => t.term), { budget: GLOSSARY_BUDGET });
      cached = { key, prompt };
      lastCode = undefined;
      return prompt;
    } catch {
      cached = { key, prompt: undefined };
      return fail("VOCABULARY_INVALID");
    }
  };
}
