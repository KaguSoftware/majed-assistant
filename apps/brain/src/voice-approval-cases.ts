import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { isApprovalCommand } from "./voice-approval.js";

/**
 * The approval matcher's behaviour as a fixture both sides check. The brain's `isApprovalCommand` decides every case
 * here; the Swift helper's `looksLikeApproval` must give the same answer for each one (its `--self-test` reads this
 * file). Any change to the brain's matcher changes this file, so the helper has to be brought along with it.
 *
 * Rewrite it with: pnpm --filter brain approval:cases
 */
export const APPROVAL_CASES_FILE = fileURLToPath(new URL("../fixtures/voice-approval-cases.json", import.meta.url));
export const APPROVAL_CASES_COMMAND = "pnpm --filter brain approval:cases";

export const ApprovalCasesSchema = z
  .object({
    version: z.literal(1),
    source: z.string(),
    cases: z.array(z.tuple([z.string(), z.boolean()])),
  })
  .strict();
export type ApprovalCases = z.infer<typeof ApprovalCasesSchema>;

/** The approval words written out, with their optional endings (approve/approved, confirm/confirmed). */
const YES = ["approved", "approve", "confirm", "confirmed", "go ahead", "do it", "send it", "send", "onaylıyorum", "onayla", "onaylandı", "onaylı", "gönder", "موافق", "ارسل", "أرسل", "ابعت", "ابعث", "ابعتها", "ارسلها"];
/** The lead words written out (ok/okay). */
const LEAD = ["yes", "yeah", "yep", "ok", "okay", "sure", "please", "bro", "man", "then", "now", "evet", "tamam", "ايوه", "نعم", "تمام", "yalla", "يلا"];
/** What may follow the approval word. */
const TAILS = ["it", "that", "this", "the message", "now", "please", "bro", "send it", "approved", "tamam", "يلا"];
/** Separators: the matcher's own, JavaScript's other whitespace (U+FEFF, U+2028, U+3000, no-break space) and ones it refuses. */
const SEPARATORS = [" ", ", ", ". ", "! ", "  ", "\t", "\n", " ", "﻿", " ", "　", " ", "\u0085", "​", "; ", " - ", "،", "?", "_", ""];
const ENDINGS = ["", ".", "!", "!!", " .", "...", "?", "؟", ",", "﻿", "  "];
const PADDING = ["", " ", "\t", "﻿", " ", " ", "\u0085", "​", "\n\n"];
/** Things that look close and must be decided the same way. */
const NEAR_MISSES = [
  "sends it", "sent", "approves", "approvedd", "aprove", "send it to Sara", "send it to Sara instead", "dont send it", "don't send it",
  "do not send it", "not approved", "yes", "ok", "okay", "please", "now", "bro", "send the draft", "send the message", "send message",
  "send a message to Ali", "approved, but change the time to 5", "what did I approve yesterday", "go", "ahead", "go  ahead", "goahead",
  "do it now please", "send it now please bro", "yes yes send it", "ok ok", "please please", "it", "send it it it", "approved approved",
  "onaylamıyorum", "gönderme", "gonder", "onayla mı", "evet", "tamam", "ارسال", "لا ترسل", "ارسلها لسارة", "موافقة", "نعم", "",
  "send it 👍", "👍", "approved 😀", "SEND", "Send It!", "APPROVED.", "yes, send it.", "Okay, approved!", "then send it", "now send it",
];
/** Casing variants, including the Turkish dotted and dotless i. */
function casings(text: string): string[] {
  const title = text.replace(/(^|\s)(\p{L})/gu, (_, space: string, letter: string) => space + letter.toUpperCase());
  const turkishUpper = text.replace(/i/g, "İ").replace(/ı/g, "I").toUpperCase();
  return [text, text.toUpperCase(), title, turkishUpper, text.replace(/i/g, "ı"), text.replace(/ı/g, "i"), text.replace(/I/g, "İ")];
}
/** Arabic written other ways: hamza forms, a tatweel, a short-vowel mark. */
function arabicForms(text: string): string[] {
  if (!/\p{Script=Arabic}/u.test(text)) return [];
  return [text.replace(/ا/g, "أ"), text.replace(/أ/g, "إ"), text.replace(/أ/g, "ا"), text.replace(/(\p{Script=Arabic})/u, "$1ـ"), text.replace(/(\p{Script=Arabic})/u, "$1َ")];
}
/** Precomposed and decomposed forms of the same text. */
function normalForms(text: string): string[] {
  return [text.normalize("NFC"), text.normalize("NFD"), text.normalize("NFKC")];
}
/** Strings around the 60-unit limit (counted in UTF-16 units after trimming), with spaces inside so they would match. */
function aroundTheLimit(): string[] {
  const out: string[] = [];
  for (const length of [58, 59, 60, 61, 62]) {
    out.push(`send${" ".repeat(length - "send".length - "it".length)}it`);
    out.push(`approved${".".repeat(length - "approved".length)}`);
    out.push(`  send${" ".repeat(length - "send".length - "it".length)}it  `);
    out.push(`ارسل${" ".repeat(length - 4 - 3)}يلا`);
  }
  const words = ["yes", "send it", "please", "now", "bro"];
  let text = "ok";
  for (let i = 0; text.length < 70; i++) {
    text += ` ${words[i % words.length]}`;
    out.push(text);
  }
  return out;
}

/** Every input, in a fixed order, without repeats. */
export function approvalCaseInputs(): string[] {
  const inputs: string[] = [];
  const add = (text: string) => inputs.push(text);
  for (const yes of YES) {
    for (const variant of [...casings(yes), ...arabicForms(yes), ...normalForms(yes)]) add(variant);
    for (const ending of ENDINGS) add(yes + ending);
    for (const pad of PADDING) add(pad + yes + pad);
    // Every lead word with a plain space and with U+FEFF; every separator with one lead word and one tail.
    for (const lead of LEAD) {
      for (const separator of [" ", "\uFEFF"]) add(lead + separator + yes);
    }
    for (const separator of SEPARATORS) {
      add(`ok${separator}${yes}`);
      add(`${yes}${separator}it`);
    }
    for (const tail of TAILS) add(`${yes} ${tail}`);
    for (const lead of LEAD) add(`${lead}, ${lead} ${yes}, please!`);
  }
  for (const lead of LEAD) {
    add(lead);
    for (const variant of casings(lead)) add(`${variant} send it`);
  }
  for (const miss of NEAR_MISSES) {
    for (const variant of [...casings(miss), ...normalForms(miss), ...arabicForms(miss)]) add(variant);
  }
  for (const text of aroundTheLimit()) add(text);
  return [...new Set(inputs)];
}

/** The brain's answer for every input. */
export function generateApprovalCases(): ApprovalCases {
  return {
    version: 1,
    source: "apps/brain/src/voice-approval.ts isApprovalCommand",
    cases: approvalCaseInputs().map((input) => [input, isApprovalCommand(input)] as [string, boolean]),
  };
}

/** The file's text: one case per line, so a change shows as a readable diff. */
export function formatApprovalCases(cases: ApprovalCases): string {
  const lines = cases.cases.map((entry) => `    ${JSON.stringify(entry)}`);
  return `{\n  "version": ${cases.version},\n  "source": ${JSON.stringify(cases.source)},\n  "cases": [\n${lines.join(",\n")}\n  ]\n}\n`;
}

export function readApprovalCasesFile(): string {
  return readFileSync(APPROVAL_CASES_FILE, "utf8");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const text = formatApprovalCases(generateApprovalCases());
  writeFileSync(APPROVAL_CASES_FILE, text);
  console.log(`wrote ${APPROVAL_CASES_FILE}: ${generateApprovalCases().cases.length} cases, ${Buffer.byteLength(text)} bytes`);
}
