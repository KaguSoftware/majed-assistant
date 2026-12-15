import { describe, expect, it } from "vitest";
import {
  APPROVAL_CASES_COMMAND,
  ApprovalCasesSchema,
  approvalCaseInputs,
  expandAlternatives,
  formatApprovalCases,
  generateApprovalCases,
  readApprovalCasesFile,
} from "./voice-approval-cases.js";
import { APPROVAL_LEAD, APPROVAL_SOURCE, APPROVAL_TAIL, APPROVAL_YES } from "./voice-approval.js";

describe("voice approval cases: the fixture the Swift helper checks itself against", () => {
  it("voice approval cases: the committed file is exactly what the brain's matcher gives now", () => {
    let committed = "";
    try {
      committed = readApprovalCasesFile();
    } catch {
      throw new Error(`apps/brain/fixtures/voice-approval-cases.json is missing; run: ${APPROVAL_CASES_COMMAND}`);
    }
    const fresh = formatApprovalCases(generateApprovalCases());
    if (committed !== fresh) {
      throw new Error(
        `apps/brain/fixtures/voice-approval-cases.json is out of date with isApprovalCommand; run: ${APPROVAL_CASES_COMMAND}, ` +
          "then rebuild the helper (swift build -c release, --self-test) so looksLikeApproval agrees with it",
      );
    }
  });
  it("voice approval cases: the file is valid, a few thousand cases, under 300 KB, with both answers", () => {
    const text = readApprovalCasesFile();
    const parsed = ApprovalCasesSchema.parse(JSON.parse(text));
    expect(parsed.cases.length).toBeGreaterThan(2000);
    expect(Buffer.byteLength(text)).toBeLessThan(300_000);
    expect(parsed.cases.some(([, yes]) => yes)).toBe(true);
    expect(parsed.cases.some(([, yes]) => !yes)).toBe(true);
    expect(new Set(parsed.cases.map(([input]) => input)).size).toBe(parsed.cases.length);
  });
  it("voice approval cases: the cases from the reviews are in it, with the brain's answers", () => {
    const cases = new Map(ApprovalCasesSchema.parse(JSON.parse(readApprovalCasesFile())).cases);
    expect(cases.get("send it")).toBe(true);
    expect(cases.get("don't send it")).toBe(false);
    expect(cases.get("approved")).toBe(true);
    expect(cases.get("send\uFEFFit")).toBe(true);
    expect(cases.get("yes\uFEFFsend it")).toBe(true);
    expect(cases.get("send the draft")).toBe(false);
  });
  it("voice approval cases: the brain's pattern is byte-for-byte what it was before the tails were named", () => {
    expect(APPROVAL_SOURCE).toBe(
      String.raw`^(?:(?:yes|yeah|yep|ok(?:ay)?|sure|please|bro|man|then|now|evet|tamam|ايوه|نعم|تمام|yalla|يلا)[\s,.!]+)*(?:approved?|confirm(?:ed)?|go ahead|do it|send it|send|onaylıyorum|onayla|onaylandı|onaylı|gönder|موافق|ارسل|أرسل|ابعت|ابعث|ابعتها|ارسلها)(?:[\s,.!]+(?:(?:approved?|confirm(?:ed)?|go ahead|do it|send it|send|onaylıyorum|onayla|onaylandı|onaylı|gönder|موافق|ارسل|أرسل|ابعت|ابعث|ابعتها|ارسلها)|(?:yes|yeah|yep|ok(?:ay)?|sure|please|bro|man|then|now|evet|tamam|ايوه|نعم|تمام|yalla|يلا)|it|that|this|the message|now|please))*[\s.!]*$`,
    );
  });
  it("voice approval cases: the word lists are expanded from the pattern's own groups, optional endings included", () => {
    expect(expandAlternatives(String.raw`(?:approved?|confirm(?:ed)?|go ahead)`)).toEqual(["approve", "approved", "confirm", "confirmed", "go ahead"]);
    expect(expandAlternatives(String.raw`(?:ok(?:ay)?|a(?:b|c)d)`)).toEqual(["ok", "okay", "abd", "acd"]);
    for (const unsupported of [String.raw`(?:a[bc])`, String.raw`(?:a+)`, String.raw`(?:a\s)`, String.raw`(?:a.)`, "no group"]) {
      expect(() => expandAlternatives(unsupported), unsupported).toThrow();
    }
  });
  it("voice approval cases: every word in the brain's three lists is in the inputs, so a new word makes new cases", () => {
    const inputs = new Set(approvalCaseInputs());
    for (const yes of expandAlternatives(APPROVAL_YES)) expect(inputs.has(yes), yes).toBe(true);
    for (const lead of expandAlternatives(APPROVAL_LEAD)) expect(inputs.has(`${lead} send it`), lead).toBe(true);
    for (const tail of expandAlternatives(APPROVAL_TAIL)) expect(inputs.has(`send it ${tail}`), tail).toBe(true);
  });
  it("voice approval cases: a tail word added to the brain's list adds cases (so the committed file goes out of date)", () => {
    const wider = approvalCaseInputs({ yes: APPROVAL_YES, lead: APPROVAL_LEAD, tail: APPROVAL_TAIL.replace(/\)$/, "|the email)") });
    expect(wider).toContain("send it the email");
    expect(new Set(approvalCaseInputs()).has("send it the email")).toBe(false);
  });
  it("voice approval cases: JavaScript's other whitespace (VT, FF, CR, U+2029, U+1680, U+202F, U+205F, U+2000 to U+200A) is in the cases", () => {
    const inputs = new Set(approvalCaseInputs());
    for (const code of [0x0b, 0x0c, 0x0d, 0x2029, 0x1680, 0x202f, 0x205f, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x200a]) {
      const space = String.fromCodePoint(code);
      expect(inputs.has(`ok${space}send it`), code.toString(16)).toBe(true);
      expect(inputs.has(`send it${space}it`), code.toString(16)).toBe(true);
    }
  });
});
