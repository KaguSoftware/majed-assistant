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
 *   - that draft is less than VOICE_APPROVAL_WINDOW_MS old;
 *   - the recogniser was sure of the words (see isUnsureRecognition). An unsure approval never approves and never
 *     reaches a model, on any route. If a draft really waits it says UNSURE_APPROVAL and this brain run skips that
 *     turn when the next approval looks for "the turn right before", so a clear retry finds the same draft; if not,
 *     it gives the same answer a clear approval would. Only refusals made by this run are skipped, never a stored
 *     answer that reads like one (a model can repeat the line word for word).
 * Anything else goes to the model as usual, which cannot approve.
 */

/** How long after the draft a spoken approval still counts. The inbox keeps it for longer. */
export const VOICE_APPROVAL_WINDOW_MS = 5 * 60_000;

/** Words that mean "send it". A bare "yes" or "ok" is not one: it may answer some other question in the same reply. */
export const APPROVAL_YES = String.raw`(?:approved?|confirm(?:ed)?|go ahead|do it|send it|send|onaylıyorum|onayla|onaylandı|onaylı|gönder|موافق|ارسل|أرسل|ابعت|ابعث|ابعتها|ارسلها)`;
/** Leading filler that may come before the approval word, never on its own. */
export const APPROVAL_LEAD = String.raw`(?:yes|yeah|yep|ok(?:ay)?|sure|please|bro|man|then|now|evet|tamam|ايوه|نعم|تمام|yalla|يلا)`;
/** Words that may follow the approval word, besides another approval or lead word. */
export const APPROVAL_TAIL = String.raw`(?:it|that|this|the message|now|please)`;
/**
 * One or two approval words, with filler, "please", "bro" and punctuation around them. The tail words go in without
 * their own group, so the pattern is exactly what it was before APPROVAL_TAIL was named (a test pins it).
 */
export const APPROVAL_SOURCE = String.raw`^(?:${APPROVAL_LEAD}[\s,.!]+)*${APPROVAL_YES}(?:[\s,.!]+(?:${APPROVAL_YES}|${APPROVAL_LEAD}|${APPROVAL_TAIL.slice(3, -1)}))*[\s.!]*$`;
const APPROVAL = new RegExp(APPROVAL_SOURCE, "iu");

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
  // The WhatsApp send read-back: "Ready to send to Ali: ... Say approved to send it."
  /\bready to send\b/i,
  /\bsay approved\b/i,
  /\bonay(?:ınıza|ına|a)\b/i,
  /موافقت/u,
];

export function claimsDraft(answer: string): boolean {
  return CLAIM.some((pattern) => pattern.test(answer));
}

export const NO_DRAFT_CORRECTION =
  "Correction: I did not actually make a draft, so nothing is waiting in your approvals and nothing was sent. Ask me again.";

export const NOTHING_TO_APPROVE = "There's nothing waiting for your approval right now, so nothing was sent.";

/**
 * The one threshold rule for a spoken approval (15 Dec, my call). A clipped "send it" from "don't send it" must
 * never send. Refused when the helper says `unsure`, and also when the average word confidence is below
 * UNSURE_AVERAGE even though `unsure` is false, so a helper bug cannot let a shaky approval through.
 * 0.5 matches the helper's own "not sure" line. No `recognition` (the panel, the phone, live talk) is not unsure.
 */
export const UNSURE_AVERAGE = 0.5;

export function isUnsureRecognition(recognition: { unsure: boolean; average: number } | undefined): boolean {
  if (!recognition) return false;
  return recognition.unsure || recognition.average < UNSURE_AVERAGE;
}

/**
 * What I am told when my approval was not heard clearly: it is my approval that is in doubt, nothing ran, and the
 * draft still waits for me to say it again. Fixed text, never from a model.
 */
export const UNSURE_APPROVAL = {
  en: "I'm not sure I heard your approval. Nothing was approved; the draft is still waiting. Say it again clearly.",
  tr: "Onayını doğru duyduğumdan emin değilim. Hiçbir şey onaylanmadı, taslak hâlâ bekliyor. Lütfen net bir şekilde tekrar söyle.",
  ar: "لست متأكدًا من أنني سمعت موافقتك. لم يُنفَّذ أي شيء، والمسودة ما زالت بانتظارك. قلها مرة أخرى بوضوح.",
} as const;

/**
 * A clear approval after a restart, when the turn before it reads like an unsure refusal from before the restart. The
 * refusal is not trusted from its stored text (a model can repeat it), so nothing is approved; this only says why.
 */
export const RESTARTED_SINCE_REFUSAL = {
  en: "I restarted since I asked you to repeat it, so I can't match this to the draft. Nothing was approved. It's still waiting in your approvals.",
  tr: "Senden tekrar etmeni istedikten sonra yeniden başladım, bu yüzden bunu taslakla eşleştiremiyorum. Hiçbir şey onaylanmadı. Taslak onay listende bekliyor.",
  ar: "أُعيد تشغيلي بعد أن طلبت منك أن تعيدها، لذلك لا أستطيع ربط هذا بالمسودة. لم يُنفَّذ أي شيء. المسودة ما زالت في قائمة الموافقات.",
} as const;

/** True when a stored answer is one of the three unsure lines. Used only to pick a truthful message, never to approve. */
export function isUnsureApprovalLine(answer: string | null): boolean {
  return answer !== null && (Object.values(UNSURE_APPROVAL) as string[]).includes(answer);
}

/** The line in the language of the approval words themselves: Arabic script, a Turkish approval or filler word, or English. */
export function inApprovalLanguage(message: string, lines: { en: string; tr: string; ar: string }): string {
  if (/[\u0600-\u06FF]/u.test(message)) return lines.ar;
  if (/(?:^|[\s,.!])(?:onay|gönder|evet|tamam)/iu.test(message)) return lines.tr;
  return lines.en;
}
