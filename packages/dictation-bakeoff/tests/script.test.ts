import { describe, expect, it } from "vitest";
import { loadScript, parseScript } from "../src/script.ts";
import { containsTerm } from "../src/scoring.ts";
import { DEFAULT_VOCABULARY_FILE } from "../src/paths.ts";
import { loadVocabulary } from "../src/vocabulary.ts";

describe("script file", () => {
  it("script: validates and has the planned mix of categories", async () => {
    const script = await loadScript();
    const count = (c: string) => script.sentences.filter((s) => s.category === c).length;
    expect([count("short"), count("jargon"), count("arabic"), count("turkish")]).toEqual([20, 20, 10, 10]);
    expect(count("noise")).toBeGreaterThanOrEqual(4);
    expect(count("noise")).toBeLessThanOrEqual(6);
  });
  it("script: short commands are 1 to 3 words", async () => {
    for (const s of (await loadScript()).sentences.filter((s) => s.category === "short")) expect(s.text.split(/\s+/).length, s.id).toBeLessThanOrEqual(3);
  });
  it("script: every listed term appears in its own sentence exactly as written", async () => {
    for (const s of (await loadScript()).sentences) for (const t of s.terms) expect(containsTerm(s.text, t, false), `${s.id} ${t}`).toBe(true);
  });
  it("script: noise sentences repeat an earlier one", () => {
    const base = { version: 1, sentences: [{ id: "s01", lang: "en", category: "short", text: "push it", terms: [] }] };
    expect(() => parseScript({ ...base, sentences: [...base.sentences, { id: "n01", lang: "en", category: "noise", text: "other", terms: [], repeatOf: "s01" }] })).toThrow(/differs/);
    expect(() => parseScript({ ...base, sentences: [...base.sentences, { id: "n01", lang: "en", category: "noise", text: "push it", terms: [] }] })).toThrow(/repeatOf/);
  });
  it("script: duplicate ids are rejected", () => {
    const s = { id: "s01", lang: "en", category: "short", text: "a", terms: [] };
    expect(() => parseScript({ version: 1, sentences: [s, s] })).toThrow(/duplicate/);
  });
});

