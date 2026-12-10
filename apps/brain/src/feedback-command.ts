/**
 * "Note this as an issue": spoken or typed feedback, saved straight to the local feedback table.
 *
 * Caught in the brain before any model sees the message, like "offload now", so a model can never answer
 * "noted" without anything being saved. The whole message is kept as the note, since it usually carries the
 * detail ("note this as an issue, the meeting was at 3 not 4"). It is attached to the answer before it.
 *
 * Approved on 10 Dec as the one exception to "writes only make drafts": it writes only to Majed's own
 * feedback log, never to an outside system.
 */

export interface FeedbackCommand {
  rating: "up" | "down";
  note: string;
}

const WORD = "(?:issue|bug|problem|feedback|complaint|mistake|correction)";
/** "note this as an issue", "log that as feedback", "add this to the issues", "flag it as a bug", "mark this down as a problem". */
const NOTE_AS = new RegExp(
  String.raw`\b(?:note|log|save|record|flag|mark|add|file|put|write)\b(?:\s+(?:this|that|it|down|up))*\s+(?:as|to|in|into|under)\s+(?:an?\s+|the\s+|my\s+)?${WORD}s?\b`,
  "i",
);
/** "issue: the free slots were wrong", "feedback - too long". */
const LABEL = new RegExp(String.raw`^\s*(?:${WORD})\s*[:\-–]\s*\S`, "i");
/** "this is an issue, note it", "that's a bug, log it". */
const IS_THEN_NOTE = new RegExp(String.raw`\b(?:is|was|that's|thats|it's|its)\s+(?:an?\s+)?${WORD}\b.{0,30}\b(?:note|log|save|record|write)\s+(?:it|this|that)\b`, "i");
/** Praise: saved with a thumbs up instead of down. Only when the message is not also about a problem. */
const PRAISE = /\b(?:good|great|perfect|nice|excellent|spot on|well done|loved?|works?|worked|right|correct)\b/i;
const NEGATIVE = /\b(?:issue|bug|problem|complaint|mistake|wrong|bad|broken|incorrect|not|didn't|doesn't|never|missed|forgot)\b/i;

export function parseFeedbackCommand(message: string): FeedbackCommand | undefined {
  const text = message.trim();
  if (!text || text.length > 2_000) return undefined;
  if (!NOTE_AS.test(text) && !LABEL.test(text) && !IS_THEN_NOTE.test(text)) return undefined;
  const up = /\bfeedback\b/i.test(text) && PRAISE.test(text) && !NEGATIVE.test(text);
  return { rating: up ? "up" : "down", note: text };
}

/** What the brain answers once the note is saved. Never said unless the save went through. */
export function feedbackSavedAnswer(rating: "up" | "down", attached: boolean): string {
  const what = rating === "up" ? "Saved as good feedback" : "Saved as an issue";
  return attached ? `${what} on my last answer.` : `${what}. There was no earlier answer in this chat, so it is saved on its own.`;
}
