/** Whisper's context holds 224 tokens, and one slot goes to <|startofprev|>, so a prompt can use at most 223. */
export const WHISPER_PROMPT_TOKENS = 223;
/** Estimated-token budget we aim for. The estimate is an upper bound, so this leaves real margin. */
export const DEFAULT_PROMPT_BUDGET = 150;
/** No caller can raise the budget past this, however it asks. */
export const MAX_PROMPT_BUDGET = 200;
export const MAX_TERM_CHARS = 60;

export interface WhisperPromptOptions {
  /** Estimated tokens the prompt may use. Default 150. Anything not a finite positive number falls back to the default; never more than 200. */
  budget?: number;
}

/**
 * An upper bound on Whisper's token count, with no tokenizer. Measured against Whisper's tokenizer, English
 * identifiers ran at about 0.4 tokens per character, so an ASCII letter or space is costed at 0.5 (a 25 percent
 * margin), and an ASCII digit or punctuation mark at 1, since those split into single tokens. Any other
 * character is costed at its UTF-8 byte count, because the tokenizer is byte-level and Arabic, Turkish letters,
 * emoji and CJK measured at 1.5 to 3 tokens per code point, which never exceeds the byte count. The ", " between
 * terms and the prefix are not included: the caller adds them.
 */
export function estimateTokens(text: string): number {
  let halves = 0;
  for (const char of text) {
    const code = char.codePointAt(0) as number;
    if (code < 0x80) halves += /[A-Za-z ]/.test(char) ? 1 : 2;
    else halves += 2 * (code < 0x800 ? 2 : code < 0x10000 ? 3 : 4);
  }
  return Math.ceil(halves / 2);
}

const UNWANTED = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu;

/** Drops control, format (zero-width, bidi) and line-separator characters, and squeezes whitespace. */
function stripUnwanted(text: string): string {
  return text.replace(UNWANTED, " ").replace(/\s+/g, " ").trim();
}

/** Cleaned, and capped at 60 code points (never splitting a surrogate pair). */
function cleanTerm(term: string): string {
  return stripUnwanted(Array.from(stripUnwanted(term)).slice(0, MAX_TERM_CHARS).join(""));
}

const PREFIX = "Glossary: ";

/** Case-insensitive and locale-independent, so Turkish dotted and dotless i stay different letters. */
function dedupeKey(term: string): string {
  return term.normalize("NFC").toLowerCase();
}

/**
 * A prompt that biases Whisper toward these terms, or undefined when none are usable. `terms` come most important first.
 * Terms are cleaned, deduplicated, and kept in priority order until one does not fit the estimated budget; then
 * it stops, so a lower-priority term never survives while a higher one is cut. The kept terms are written in reverse,
 * so the most important sit at the END, which is the part Whisper keeps if the estimate is ever wrong.
 * Format: "Glossary: a, b, c." because the guide for Whisper prompts says a list of the right spellings in the
 * transcript's own style works best, and the prefix keeps it from reading like a sentence to continue.
 */
export function whisperPrompt(terms: readonly string[], opts: WhisperPromptOptions = {}): string | undefined {
  const asked = opts.budget;
  const wanted = typeof asked === "number" && Number.isFinite(asked) && asked > 0 ? Math.floor(asked) : DEFAULT_PROMPT_BUDGET;
  const budget = Math.min(wanted, MAX_PROMPT_BUDGET);
  let used = estimateTokens(PREFIX) + 1;
  const seen = new Set<string>();
  const kept: string[] = [];
  for (const raw of terms) {
    const term = cleanTerm(raw);
    if (!term) continue;
    const key = dedupeKey(term);
    if (seen.has(key)) continue;
    const cost = estimateTokens(term) + 2;
    if (used + cost > budget) break;
    seen.add(key);
    used += cost;
    kept.push(term);
  }
  if (kept.length === 0) return undefined;
  return `${PREFIX}${kept.reverse().join(", ")}.`;
}

/**
 * For a prompt that did not come from `whisperPrompt`: the same cleaning, and the same cap. When it is too long the
 * START is cut, since Whisper keeps the end. Prompts from `whisperPrompt` pass through unchanged. Undefined if nothing is left.
 */
export function sanitizePrompt(prompt: string | undefined): string | undefined {
  if (prompt === undefined) return undefined;
  const chars = Array.from(stripUnwanted(prompt.slice(-4000)));
  let used = 0;
  let start = chars.length;
  while (start > 0) {
    const cost = estimateTokens(chars[start - 1] as string);
    if (used + cost > MAX_PROMPT_BUDGET) break;
    used += cost;
    start -= 1;
  }
  return chars.slice(start).join("").trim() || undefined;
}

/** True when a transcript is Whisper repeating the prompt back (common on silence) rather than something said. */
export function isPromptEcho(transcript: string, prompt: string): boolean {
  const norm = (s: string) => s.normalize("NFC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const heard = norm(transcript);
  if (!heard) return true;
  if (heard.startsWith("glossary")) return true;
  if (norm(prompt) === heard) return true;
  const terms = new Set(prompt.replace(/^Glossary:\s*/i, "").replace(/\.\s*$/, "").split(",").map(norm).filter(Boolean));
  const pieces = transcript.split(/[,;.]+/).map(norm).filter(Boolean);
  return pieces.length > 0 && pieces.every((piece) => terms.has(piece));
}
