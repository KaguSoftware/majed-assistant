import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { APPROVAL_LEAD, APPROVAL_TAIL, APPROVAL_YES, isApprovalCommand } from "./voice-approval.js";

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

/**
 * Every string a `(?:a|b|c)` group of the brain's pattern matches, in order: plain letters and spaces, `x?` and
 * `(?:...)` (optional or not). Anything else (a character class, `+`, `*`, an escape, `.`) throws, so a new kind of
 * pattern forces this generator to be updated rather than silently missing cases.
 */
export function expandAlternatives(group: string): string[] {
  if (!group.startsWith("(?:") || !group.endsWith(")")) throw new Error(`not a (?:...) group: ${group}`);
  let at = 3;
  const parseAlternation = (): string[] => {
    const out: string[] = [];
    let current: string[] = [""];
    while (at < group.length) {
      const char = group[at]!;
      if (char === "|") {
        out.push(...current);
        current = [""];
        at += 1;
        continue;
      }
      if (char === ")") {
        out.push(...current);
        return out;
      }
      let piece: string[];
      if (group.startsWith("(?:", at)) {
        at += 3;
        piece = parseAlternation();
        if (group[at] !== ")") throw new Error(`unclosed group in ${group}`);
        at += 1;
      } else if ("\\[]+*.^$(){}".includes(char)) {
        throw new Error(`the approval words use "${char}", which the case generator does not expand: ${group}`);
      } else {
        piece = [char];
        at += 1;
      }
      if (group[at] === "?") {
        piece = ["", ...piece];
        at += 1;
      }
      const pieces = piece;
      current = current.flatMap((head) => pieces.map((tail) => head + tail));
    }
    throw new Error(`unclosed group in ${group}`);
  };
  const words = parseAlternation();
  if (at !== group.length - 1) throw new Error(`text after the group in ${group}`);
  return words;
}

/** The brain's three word lists, as its pattern holds them. */
export interface ApprovalSources {
  yes: string;
  lead: string;
  tail: string;
}
const BRAIN_SOURCES: ApprovalSources = { yes: APPROVAL_YES, lead: APPROVAL_LEAD, tail: APPROVAL_TAIL };

/**
 * Separators: the matcher's own; every kind of whitespace JavaScript's `\s` covers (tab, LF, VT, FF, CR, U+00A0,
 * U+1680, U+2000 to U+200A, U+2028, U+2029, U+202F, U+205F, U+3000, U+FEFF); and ones it refuses (U+0085, U+200B,
 * punctuation it does not allow).
 */
const SEPARATORS = [
  " ", ", ", ". ", "! ", "  ", "\t", "\n", "\u000B", "\u000C", "\r", "\u00A0", "\uFEFF", "\u2028", "\u2029", "\u1680", "\u202F", "\u205F",
  "\u2000", "\u2001", "\u2002", "\u2003", "\u2004", "\u2005", "\u2006", "\u2007", "\u2008", "\u2009", "\u200A", "\u3000",
  "\u0085", "\u200B", "; ", " - ", "،", "?", "_", "",
];
const ENDINGS = ["", ".", "!", "!!", " .", "...", "?", "؟", ",", "\uFEFF", " \u2028"];
const PADDING = ["", " ", "\t", "\uFEFF", "\u00A0", "\u2028", "\u0085", "\u200B", "\n\n", "\u000B", "\r", "\u2029", "\u3000"];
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
  return [text.replace(/ا/g, "أ"), text.replace(/أ/g, "إ"), text.replace(/أ/g, "ا"), text.replace(/(\p{Script=Arabic})/u, "$1\u0640"), text.replace(/(\p{Script=Arabic})/u, "$1\u064E")];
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

/** Every input, in a fixed order, without repeats. The words come from the brain's own pattern. */
export function approvalCaseInputs(sources: ApprovalSources = BRAIN_SOURCES): string[] {
  const YES = expandAlternatives(sources.yes);
  const LEAD = expandAlternatives(sources.lead);
  // The tail words, plus approval and lead words, which may also follow the approval word.
  const TAILS = [...expandAlternatives(sources.tail), "bro", "send it", "approved", "tamam", "\u064A\u0644\u0627"];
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
  for (const tail of TAILS) {
    add(tail);
    for (const variant of casings(tail)) add(`send it ${variant}`);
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
