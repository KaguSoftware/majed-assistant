import { describe, expect, it } from "vitest";
import { normalize } from "../src/normalize.ts";
import { containsTerm, termScore, wordErrorRate, wordErrors } from "../src/scoring.ts";

describe("normalisation", () => {
  it("normalize: lowercases and strips punctuation in English", () => {
    expect(normalize("Open the PR, please!", "en")).toEqual(["open", "the", "pr", "please"]);
  });
  it("normalize: Turkish capital I becomes dotless i and dotted İ becomes i", () => {
    expect(normalize("IŞIK İstanbul", "tr")).toEqual(["ışık", "istanbul"]);
  });
  it("normalize: Turkish apostrophe suffix matches the unapostrophised spelling", () => {
    expect(normalize("Kagu'ya", "tr")).toEqual(normalize("Kaguya", "tr"));
  });
  it("normalize: Arabic diacritics and tatweel are removed", () => {
    expect(normalize("مَرْحَبًا بـــك", "ar")).toEqual(["مرحبا", "بك"]);
  });
  it("normalize: Arabic question mark and comma are punctuation", () => {
    expect(normalize("ما هي مواعيدي؟ نعم،", "ar")).toEqual(["ما", "هي", "مواعيدي", "نعم"]);
  });
  it("normalize: numbers above 99 stay as written, so '150' is not 'one hundred fifty'", () => {
    expect(wordErrorRate("at 150", "at one hundred fifty", "en")).toBeGreaterThan(0);
  });
});

describe("word error rate", () => {
  it("wer: identical text is 0", () => expect(wordErrorRate("push it", "Push it.", "en")).toBe(0));
  it("wer: one substitution in four words is 0.25", () => expect(wordErrorRate("open the pull request", "open the pool request", "en")).toBe(0.25));
  it("wer: empty output is 1 (all deletions)", () => expect(wordErrorRate("push it", "", "en")).toBe(1));
  it("wer: insertions can push it above 1", () => expect(wordErrorRate("stop", "please stop right now", "en")).toBe(3));
  it("wer: counts substitutions, deletions and insertions separately", () => {
    expect(wordErrors("a b c d", "a x c d e", "en")).toEqual({ substitutions: 1, deletions: 0, insertions: 1, refWords: 4 });
    expect(wordErrors("a b c d", "a d", "en")).toMatchObject({ deletions: 2, substitutions: 0, insertions: 0 });
  });
  it("wer: Turkish casing difference alone is not an error", () => expect(wordErrorRate("Işık yandı", "ışık YANDI", "tr")).toBe(0));
});

describe("term accuracy", () => {
  it("term accuracy: 'github' does not count as 'GitHub' (exact) but does case-insensitively", () => {
    expect(termScore(["GitHub"], "open github now")).toEqual({ total: 1, exact: 0, caseInsensitive: 1 });
  });
  it("term accuracy: 'PRs' is not a hit for 'PR'", () => {
    expect(containsTerm("open the PRs", "PR", false)).toBe(false);
    expect(containsTerm("open the PR.", "PR", false)).toBe(true);
  });
  it("term accuracy: 'PR' is not found inside 'sprint'", () => expect(containsTerm("sprint", "pr", true)).toBe(false));
  it("term accuracy: multi-word term must come out as written, with trailing punctuation allowed", () => {
    expect(containsTerm("Open Kagu OS.", "Kagu OS", false)).toBe(true);
    expect(containsTerm("open cargo OS", "Kagu OS", true)).toBe(false);
  });
  it("term accuracy: terms with slash, hyphen and dot are literal", () => {
    expect(containsTerm("rebase lane/voice on main", "lane/voice", false)).toBe(true);
    expect(containsTerm("push toofi-op now", "toofi-op", false)).toBe(true);
    expect(containsTerm("docsXHANDOFFYmd", "docs/HANDOFF.md", true)).toBe(false);
  });
  it("term accuracy: a term next to Turkish letters is not a word boundary hit", () => {
    expect(containsTerm("WhatsApp'taki mesajlar", "WhatsApp", false)).toBe(true);
    expect(containsTerm("WhatsAppçı", "WhatsApp", false)).toBe(false);
  });
  it("term accuracy: no terms gives total 0", () => expect(termScore([], "anything")).toEqual({ total: 0, exact: 0, caseInsensitive: 0 }));
});
