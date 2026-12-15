/** Whisper's context holds 224 tokens, and one slot goes to <|startofprev|>, so a prompt can use at most 223. */
export const WHISPER_PROMPT_TOKENS = 223;
/** Estimated-token budget we aim for. */
export const DEFAULT_PROMPT_BUDGET = 120;
/** No caller can raise the budget past this, however it asks. */
export const MAX_PROMPT_BUDGET = 150;
export const MAX_TERM_CHARS = 60;

export interface WhisperPromptOptions {
  /** Estimated tokens the prompt may use. Default 120. Anything not a finite positive number falls back to the default; never more than 150. */
  budget?: number;
}

/**
 * An estimate of Whisper's token count with no tokenizer, not a bound. Lowercase ASCII letters and spaces cost 0.5,
 * every other ASCII character (uppercase, digits, punctuation) costs 1, and any other code point costs its UTF-8
 * byte count (the tokenizer is byte-level; Arabic, Turkish letters, emoji and CJK measured at 1.5 to 3 tokens per
 * code point). Measured against Whisper's tokenizer the worst case for realistic text is about 1.45x the estimate and the 150 cap keeps that
 * under the 223-token window. The worst measured case overall is about 1.67x, for gibberish made of rare letters
 * (230 real tokens at the 150 cap): not a realistic vocabulary, and on overflow Whisper keeps the end, where the
 * most important terms sit. Realistic sets measured at most 130 real tokens at the cap. The ", " between terms and the prefix are
 * not included here: `whisperPrompt` adds them. The builder and `sanitizePrompt` both use this one estimator.
 */
export function estimateTokens(text: string): number {
  let halves = 0;
  for (const char of text) {
    const code = char.codePointAt(0) as number;
    if (code < 0x80) halves += /[a-z ]/.test(char) ? 1 : 2;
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
 * For a prompt that did not come from `whisperPrompt`: the same cleaning, and the same cap with the same estimator,
 * so anything `whisperPrompt` produced passes through unchanged. A too-long prompt is cut at a ", " boundary,
 * never inside a term, keeping the END (Whisper keeps the end). Only a single term longer than the cap is cut
 * inside itself. Undefined if nothing is left.
 */
export function sanitizePrompt(prompt: string | undefined): string | undefined {
  if (prompt === undefined) return undefined;
  const cleaned = stripUnwanted(prompt.slice(-4000));
  if (estimateTokens(cleaned) <= MAX_PROMPT_BUDGET) return cleaned || undefined;
  const pieces = cleaned.split(", ");
  let kept = pieces.at(-1) as string;
  if (estimateTokens(kept) > MAX_PROMPT_BUDGET) {
    const chars = Array.from(kept);
    let start = chars.length;
    let used = 0;
    while (start > 0) {
      const cost = estimateTokens(chars[start - 1] as string);
      if (used + cost > MAX_PROMPT_BUDGET) break;
      used += cost;
      start -= 1;
    }
    return chars.slice(start).join("").trim() || undefined;
  }
  for (let i = pieces.length - 2; i >= 0; i--) {
    const next = `${pieces[i]}, ${kept}`;
    if (estimateTokens(next) > MAX_PROMPT_BUDGET) break;
    kept = next;
  }
  return kept;
}

const normalise = (s: string) => s.normalize("NFC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/**
 * True when a transcript is Whisper repeating the prompt back (common on silence) rather than something said.
 * Everything is compared after normalising (lowercase, all punctuation to spaces). With an optional leading
 * "glossary" removed, the rest is an echo when it equals a contiguous run of the prompt's terms in the prompt's
 * own order: 2 or more terms, or 1 or more when the "glossary" prefix was present; or when such a run is
 * repeated back to back (the repetition loop). A single term said alone, the same term repeated, terms in
 * another order and sentences are speech. Not caught, by choice: misspelled echoes and echoes with a tail such
 * as "Thank you." Empty or punctuation-only text counts as no speech.
 */
export function isPromptEcho(transcript: string, prompt: string): boolean {
  const heard = normalise(transcript);
  if (!heard) return true;
  const terms = prompt.replace(/^Glossary:\s*/i, "").replace(/\.\s*$/, "").split(",").map(normalise).filter(Boolean);
  const prefixed = /^\s*glossary\b/i.test(transcript);
  const rest = prefixed ? normalise(transcript.replace(/^\s*glossary\b/i, "")) : heard;
  if (!rest) return true;
  const minRun = prefixed ? 1 : 2;
  for (let i = 0; i < terms.length; i++) {
    for (let j = i + minRun; j <= terms.length; j++) {
      const run = terms.slice(i, j).join(" ");
      if (rest === run) return true;
      const copies = Math.round((rest.length + 1) / (run.length + 1));
      if (copies >= 2 && rest === Array(copies).fill(run).join(" ")) return true;
    }
  }
  return false;
}
