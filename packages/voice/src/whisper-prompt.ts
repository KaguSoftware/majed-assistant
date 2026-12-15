/** Whisper only reads the last 224 tokens of an initial prompt. */
export const WHISPER_PROMPT_TOKENS = 224;
/** Estimated-token budget we aim for: well under the window, because the estimate below is not a real tokenizer. */
export const DEFAULT_PROMPT_BUDGET = 150;
export const MAX_TERM_CHARS = 60;

export interface WhisperPromptOptions {
  /** Estimated tokens the prompt may use. Default 150, never more than 200. */
  budget?: number;
}

/**
 * Conservative token estimate with no tokenizer: 1 token per 3 characters (rounded up), plus 2 for the
 * ", " separator. English and identifiers like "kagu-os" tokenize at about 1 per 3 to 4 characters, so this overcounts.
 */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 3);
}

/** Drops control characters (newlines and tabs included), squeezes spaces, caps the length. */
function cleanTerm(term: string): string {
  return term.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ").replace(/\s+/g, " ").trim().slice(0, MAX_TERM_CHARS).trim();
}

const PREFIX = "Glossary: ";

/**
 * A prompt that biases Whisper toward these terms, or undefined when none are usable. `terms` come most important first.
 * Terms are cleaned (control characters, 60-character cap, duplicates), then kept in priority order until the
 * estimated budget is full, so the lowest-priority terms are the ones cut. The kept terms are written in reverse,
 * so the most important sit at the END, which is the part Whisper keeps if the estimate is ever wrong.
 * Format: "Glossary: a, b, c." because the guide for Whisper prompts says a list of the right spellings in the
 * transcript's own style works best, and the prefix keeps it from reading like a sentence to continue.
 */
export function whisperPrompt(terms: readonly string[], opts: WhisperPromptOptions = {}): string | undefined {
  const budget = Math.min(opts.budget ?? DEFAULT_PROMPT_BUDGET, 200);
  let used = estimateTokens(PREFIX) + 1;
  const seen = new Set<string>();
  const kept: string[] = [];
  for (const raw of terms) {
    const term = cleanTerm(raw);
    if (!term) continue;
    const key = term.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const cost = estimateTokens(term) + 2;
    if (used + cost > budget) continue;
    used += cost;
    kept.push(term);
  }
  if (kept.length === 0) return undefined;
  return `${PREFIX}${kept.reverse().join(", ")}.`;
}
