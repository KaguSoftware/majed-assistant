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
  return THINK_ASKED.test(text) || PERCENT.test(text) || ARITHMETIC.test(text) || DATE_MATH.test(text) || FREE_SLOT.test(text);
}

const THINK_ASKED = /^\s*think\s+(?:hard|carefully|it through|about (?:it|this))\b/i;
// A number with a percent sign is everyday text ("battery at 20%") unless it asks for a share: "15% of", "20% off",
// "what percent", or Turkish "%18'i" / "yüzde 18'i".
const PERCENT =
  /\d\s*%\s*(?:of|off)\b|\b\d+\s*percent (?:of|off)\b|\bwhat (?:percent|percentage)\b|(?:%\s*|yüzde\s*)\d+['’]?(?:i|ı|u|ü|si|sı|su|sü)(?![\p{L}])/iu;
// "+", "*", "×", "÷" and "^" between numbers are sums. "-", "/" and "x" also appear in ranges, dates and times
// (2 - 3 pages, 10/12, 09:00-10:30), so they count only when the message is the sum itself or asks for it.
const ARITHMETIC =
  /\d\s*[+*×÷^]\s*\d|^\s*[\d.,]+(?:\s*[-/x]\s*[\d.,]+)+\s*[?=]?\s*$|\b(?:what(?:'s|s| is)|how much is|calculate|compute)\s+[\d.,]+\s*[-/x]\s*[\d.,]+|\d\s*(?:times|plus|minus|multiplied by|divided by)\s*\d|\bsquare root of\s*\d|\d\s+squared\b|\b(?:calculate|compute|average)\b[^.?!]*\d|\bsplit\b[^.?!]*(?:\d[\d.,]*\s*(?:tl|lira|try|\$|€|£|usd|eur|euros?|dollars?)(?![\p{L}])|\b(?:between|among)\s+(?:\d+|two|three|four|five|six)\s+(?:people|persons|friends|of us)\b|\b(?:\d+|two|three|four|five|six)\s+ways\b)|\bhesapla|\bkaç eder|احسب/iu;
// "how long" alone is a travel time or a duration to look up; it needs "until", "between" or "since" to be date math.
// "10 minutes ago" is a lookup too, not a sum.
const DATE_MATH =
  /\bhow many\b[^.?!]*\b(?:days?|weeks?|months?|years?|hours?|minutes?|mins)\b|\b(?:days?|weeks?|months?|hours?|minutes?)\s+(?:until|till|left|between|from now)\b|\bhow long\b[^.?!]*\b(?:between|until|till|since)\b|\bwhat day of the week\b|\bwhich day (?:does|will|did)\b[^.?!]*\bfall\b|kaç\s+(?:gün|hafta|ay|yıl|saat|dakika)|كم\s+(?:يوم|أسبوع|شهر|ساعة|دقيقة)/iu;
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
