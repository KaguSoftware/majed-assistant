import { describe, expect, it } from "vitest";
import { loadScript, parseScript } from "../src/script.ts";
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
    for (const s of (await loadScript()).sentences) for (const t of s.terms) expect(s.text, `${s.id} ${t}`).toContain(t);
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

describe("bake-off vocabulary", () => {
  it("vocabulary: is sorted by priority and a strict superset of the script's terms", async () => {
    const vocab = await loadVocabulary(DEFAULT_VOCABULARY_FILE);
    const priorities = vocab.map((t) => t.priority);
    expect(priorities).toEqual([...priorities].sort((a, b) => b - a));
    const have = new Set(vocab.map((t) => t.term));
    const wanted = new Set((await loadScript()).sentences.flatMap((s) => s.terms));
    for (const t of wanted) expect(have.has(t), t).toBe(true);
    expect(have.size).toBeGreaterThan(wanted.size + 30);
    expect(vocab.length).toBeGreaterThanOrEqual(90);
  });
});
