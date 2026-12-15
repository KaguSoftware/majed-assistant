import { describe, expect, it } from "vitest";
import {
  APPROVAL_CASES_COMMAND,
  ApprovalCasesSchema,
  formatApprovalCases,
  generateApprovalCases,
  readApprovalCasesFile,
} from "./voice-approval-cases.js";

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
    expect(cases.get("send﻿it")).toBe(true);
    expect(cases.get("yes﻿send it")).toBe(true);
    expect(cases.get("send the draft")).toBe(false);
  });
});
