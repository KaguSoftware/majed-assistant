/**
 * Spoken approval (11 Dec, my call): the assistant reads the draft back, I say "approved", and it runs,
 * without opening the approvals inbox.
 *
 * Caught in the brain before any model sees the message, like "offload now" and "note this as an issue", so a
 * model can never approve anything: the approval is my own words, matched here, and it goes through the same
 * `gateway.approve` as the inbox button, with the hash of the draft that was read to me.
 *
 * It only counts when all of this holds:
 *   - the message is only an approval ("approved", "send it", "yes send it"), nothing else;
 *   - it came from push-to-talk or live talk (the request has `voice` set). The wake phrase does not send
 *     `voice`, and anyone in the room can say it, so a wake-phrase "approved" is never an approval;
 *   - the turn right before it, in the same conversation, made exactly one draft, still pending;
 *   - that draft is less than VOICE_APPROVAL_WINDOW_MS old.
 * Anything else goes to the model as usual, which cannot approve.
 */

/** How long after the draft a spoken approval still counts. The inbox keeps it for longer. */
export const VOICE_APPROVAL_WINDOW_MS = 5 * 60_000;

/** Words that mean "send it". A bare "yes" or "ok" is not one: it may answer some other question in the same reply. */
export const APPROVAL_YES = String.raw`(?:approved?|confirm(?:ed)?|go ahead|do it|send it|send|onaylıyorum|onayla|onaylandı|onaylı|gönder|موافق|ارسل|أرسل|ابعت|ابعث|ابعتها|ارسلها)`;
/** Leading filler that may come before the approval word, never on its own. */
export const APPROVAL_LEAD = String.raw`(?:yes|yeah|yep|ok(?:ay)?|sure|please|bro|man|then|now|evet|tamam|ايوه|نعم|تمام|yalla|يلا)`;
/** One or two approval words, with filler, "please", "bro" and punctuation around them. */
const APPROVAL = new RegExp(
  String.raw`^(?:${APPROVAL_LEAD}[\s,.!]+)*${APPROVAL_YES}(?:[\s,.!]+(?:${APPROVAL_YES}|${APPROVAL_LEAD}|it|that|this|the message|now|please))*[\s.!]*$`,
  "iu",
);

export function isApprovalCommand(message: string): boolean {
  const text = message.trim();
  if (!text || text.length > 60) return false;
  return APPROVAL.test(text);
}

/**
 * The answer says something waits for approval, or was sent or drafted. Used only when the turn made no draft,
 * to correct the answer: a model saying "sent for approval" with nothing in the inbox was the 11 Dec WhatsApp bug.
 */
const CLAIM = [
  /\b(?:sent|submitted|sending|waiting|pending|queued|put|added|is|it's)\b[^.?!\n]{0,40}\bapprov/i,
  /\bapprov\w*\s+(?:inbox|tab|queue|list)\b/i,
  /\b(?:i(?:'ve| have)?|it's|it is)\s+(?:drafted|made (?:a|the) draft|created (?:a|the) draft|prepared (?:a|the) draft)/i,
  /\bdraft\b[^.?!\n]{0,30}\b(?:ready|waiting|pending|created|made)\b/i,
  /^\s*drafted[.!]?\s*$/i,
  /\bonay(?:ınıza|ına|a)\b/i,
  /موافقت/u,
];

export function claimsDraft(answer: string): boolean {
  return CLAIM.some((pattern) => pattern.test(answer));
}

export const NO_DRAFT_CORRECTION =
  "Correction: I did not actually make a draft, so nothing is waiting in your approvals and nothing was sent. Ask me again.";

export const NOTHING_TO_APPROVE = "There's nothing waiting for your approval right now, so nothing was sent.";
