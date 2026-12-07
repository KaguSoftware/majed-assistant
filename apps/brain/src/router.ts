import type { Model } from "@assistant/mcp-server";

export interface Route {
  model: Model;
  /** The message with "ask Claude" removed. */
  text: string;
  /** Why this model: the default, Majed asked for Claude, or it is a coding task. */
  reason: "default" | "asked" | "task";
}

// "ask Claude" or "tell Claude" at the very start, then a space, punctuation or the end.
const ASK_CLAUDE = /^\s*(?:ask|tell)\s+claude(?=$|[\s,:;.!?\-–—])[\s,:;.!?\-–—]*/i;

/**
 * Who answers. Qwen, unless the message starts with "ask Claude" or
 * "tell Claude", or it is a coding task. Nothing else switches it: there is
 * no guessing about when to escalate.
 */
export function route(message: string, options: { task?: boolean } = {}): Route {
  if (options.task) return { model: "claude", text: message.trim(), reason: "task" };
  const match = ASK_CLAUDE.exec(message);
  if (!match) return { model: "qwen", text: message.trim(), reason: "default" };
  const rest = message.slice(match[0].length).trim();
  return { model: "claude", text: rest || message.trim(), reason: "asked" };
}

/**
 * Qwen's thinking mode: off for quick lookups, on for longer asks and for any
 * message with more than one question, which it otherwise answers only the
 * last of. A caller can force either with `think` on the request.
 */
export function shouldThink(message: string, override?: boolean): boolean {
  return override ?? (message.length > 280 || countQuestions(message) > 1);
}

// Words that start a question in English, Turkish and Arabic. Spoken text often has no question marks.
const QUESTION_START =
  /^(?:what|what's|whats|when|where|who|whom|whose|why|how|which|is|are|am|was|were|do|does|did|can|could|will|would|should|shall|have|has|had|any|anything|ما|ماذا|متى|أين|اين|من|كيف|لماذا|هل|كم)(?![\p{L}\p{N}'])/iu;
// Turkish puts the question word or the particle anywhere in the clause: "Perşembe ne var", "Kemal yazdı mı".
const TURKISH_QUESTION =
  /(?<![\p{L}])(?:ne|neler|nerede|nereye|kim|kime|nasıl|neden|niye|hangi|kaç|m[ıiuü](?:yım|sın|yız|sınız|dır|ydı)?)(?![\p{L}])/iu;

/**
 * How many questions a message asks: the question marks, or the clauses that
 * start like a question, whichever is more. "What's on Thursday and did Nora
 * write?" is two.
 */
export function countQuestions(message: string): number {
  // A "?" in a link or inside quotes is not a question Majed asks.
  const text = message
    .replace(/\b(?:https?:\/\/|www\.)\S+/gi, " ")
    .replace(/"[^"]*"|“[^”]*”|«[^»]*»/g, " ");
  const marks = (text.match(/[?؟]/g) ?? []).length;
  const clauses = text
    .split(/[?؟.!;\n]+|\s+(?:and|also|plus|then|ve|bir de|و)\s+/iu)
    .map((c) => c.trim().replace(/^(?:and|also|plus|then|ve|و)\s+/iu, ""))
    .filter(Boolean);
  const asked = clauses.filter((c) => QUESTION_START.test(c) || TURKISH_QUESTION.test(c)).length;
  return Math.max(marks, asked);
}
