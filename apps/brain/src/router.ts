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

/**
 * Whether a message needs real reasoning: arithmetic, date math or finding a free slot. The instruct model answers
 * those fast and wrong ("11 days until New Year" on 9 Dec), so the brain hands them to the thinking model when one
 * is set (QWEN_THINKING_MODEL). Everything else stays on the fast model. Kept narrow on purpose: a false positive
 * costs a model swap and half a minute, a miss costs a wrong sum. "think hard ..." at the start forces it.
 */
export function needsReasoning(message: string): boolean {
  const text = message.replace(/\b(?:https?:\/\/|www\.)\S+/gi, " ");
  return THINK_ASKED.test(text) || ARITHMETIC.test(text) || DATE_MATH.test(text) || FREE_SLOT.test(text);
}

const THINK_ASKED = /^\s*think\s+(?:hard|carefully|it through|about (?:it|this))\b/i;
// Operators between numbers. "-" and "/" and "x" only with spaces, so dates (2026-12-10, 10/12) and times (09:00-10:30) don't count.
const ARITHMETIC =
  /\d\s*[+*×÷^]\s*\d|\d\s+[-/x]\s+\d|\d\s*%|%\s*\d|\b(?:times|plus|minus|multiplied by|divided by|squared|square root of)\b\s*\d|\d\s*(?:times|plus|minus|multiplied by|divided by)\b|\b(?:calculate|compute|split|average)\b[^.?!]*\d|\b(?:hesapla|kaç eder|yüzde)|احسب/iu;
const DATE_MATH =
  /\bhow (?:many|long)\b[^.?!]*\b(?:days?|weeks?|months?|years?|hours?|minutes?|mins)\b|\b(?:days?|weeks?|months?|hours?|minutes?)\s+(?:until|till|left|since|ago|between|from now)\b|\bhow long\b[^.?!]*\b(?:between|until|till|since)\b|\bwhat day of the week\b|\bwhich day (?:does|will|did)\b[^.?!]*\bfall\b|kaç\s+(?:gün|hafta|ay|yıl|saat|dakika)|كم\s+(?:يوم|أسبوع|شهر|ساعة|دقيقة)/iu;
const FREE_SLOT =
  /\b(?:free (?:slots?|time|blocks?|hours?|windows?)|when am i free|when (?:can|could) i (?:fit|squeeze|schedule|meet)|(?:fit|squeeze) (?:in )?(?:a|an|\d)|find (?:me )?(?:a )?(?:time|slot)|focus (?:block|time)|(?:open|available) (?:slots?|windows?))\b|ne zaman boş|boş (?:vakt|zaman|saat)|müsait (?:miyim|olduğum|saat|zaman)|متى (?:أكون )?(?:متفرغ|فاضي)|وقت فراغ/iu;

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
