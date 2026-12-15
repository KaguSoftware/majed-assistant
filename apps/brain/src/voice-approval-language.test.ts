import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { inApprovalLanguage } from "./voice-approval.js";

const lines = { en: "en", tr: "tr", ar: "ar" };
const at = (code: number) => `ok ${String.fromCodePoint(code)}`;

describe("voice approval: the refusal line's language", () => {
  it("voice approval language: the Arabic block from U+0600 to U+06FF picks Arabic, the code points just outside do not", () => {
    expect(inApprovalLanguage(at(0x0600), lines)).toBe("ar");
    expect(inApprovalLanguage(at(0x06ff), lines)).toBe("ar");
    expect(inApprovalLanguage(at(0x0645), lines)).toBe("ar");
    expect(inApprovalLanguage(at(0x05ff), lines)).toBe("en");
    expect(inApprovalLanguage(at(0x0700), lines)).toBe("en");
  });
  it("voice approval language: the range is written with escapes, so no invisible character hides in the source", () => {
    const source = readFileSync(fileURLToPath(new URL("./voice-approval.ts", import.meta.url)), "utf8");
    const backslash = String.fromCharCode(92);
    expect(source).toContain(`[${backslash}u0600-${backslash}u06FF]`);
    expect(source.includes(String.fromCodePoint(0x0600))).toBe(false);
  });
});
