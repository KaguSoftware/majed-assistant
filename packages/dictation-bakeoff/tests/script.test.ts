import { describe, expect, it } from "vitest";
import { loadScript, parseScript, references } from "../src/script.ts";
import { bestMatch, containsTerm, errorCount } from "../src/scoring.ts";
import { DEFAULT_VOCABULARY_FILE } from "../src/paths.ts";
import { loadVocabulary } from "../src/vocabulary.ts";

describe("script file", () => {
  it("script: out-of-list terms are absent from the vocabulary and every other term is in it", async () => {
    const have = new Set((await loadVocabulary(DEFAULT_VOCABULARY_FILE)).map((t) => t.term));
    const sentences = (await loadScript()).sentences;
    const out = sentences.flatMap((s) => s.outOfList ?? []);
    expect(out.length).toBeGreaterThanOrEqual(14);
    expect(sentences.filter((s) => s.outOfList).length).toBeGreaterThanOrEqual(6);
    for (const s of sentences) {
      for (const t of s.outOfList ?? []) {
        expect(s.terms, `${s.id} ${t}`).toContain(t);
        expect(have.has(t), `${s.id} ${t} must not be in the list`).toBe(false);
      }
      for (const t of s.terms.filter((x) => !(s.outOfList ?? []).includes(x))) expect(have.has(t), `${s.id} ${t} must be in the list`).toBe(true);
    }
  });
  it("script: every sentence with a spoken hint accepts its spoken word form, and t02 and a04 accept digit forms", async () => {
    const byId = new Map((await loadScript()).sentences.map((s) => [s.id, s]));
    for (const s of byId.values()) if (s.spoken) expect(errorCount(bestMatch(references(s), s.spoken, s.lang)), `${s.id}: "${s.spoken}"`).toBe(0);
    expect(byId.get("j02")?.accept).toContain("Start a new worktree for lane slash voice and run the tests there.");
    expect(byId.get("t02")?.accept).toContain("Yarın sabah 9'da toplantı ekle.");
    expect(byId.get("a04")?.accept).toContain("أضف اجتماعاً غداً الساعة 10 صباحاً");
  });
  it("script: the confusable sentences hold ordinary words that sound like list terms and no terms", async () => {
    const c = (await loadScript()).sentences.filter((s) => s.category === "confusable");
    expect(c.map((s) => s.text.toLowerCase()).join(" ")).toMatch(/cargo[\s\S]*paddle[\s\S]*hubby[\s\S]*queen[\s\S]*sequel light enough[\s\S]*major/);
    for (const s of c) expect(s.terms).toEqual([]);
  });

  it("script: validates and has the planned mix of categories", async () => {
    const script = await loadScript();
    const count = (c: string) => script.sentences.filter((s) => s.category === c).length;
    expect([count("short"), count("jargon"), count("arabic"), count("turkish"), count("confusable")]).toEqual([20, 28, 10, 10, 6]);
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


import { orderVocabulary, type VocabularyTerm } from "../src/vocabulary.ts";
describe("vocabulary order", () => {
  const t = (term: string, source: VocabularyTerm["source"]): VocabularyTerm => ({ term, spoken: [], heardAs: [], source, priority: 0 });
  it("order: sources take turns, a source that runs out is skipped, and the result does not depend on input order", () => {
    const input = [t("g1", "terms"), t("g2", "terms"), t("g3", "terms"), t("r1", "repo"), t("p1", "person")];
    const a = orderVocabulary(input);
    expect(a.map((x) => x.source)).toEqual(["terms", "repo", "terms", "person", "terms"]);
    expect(orderVocabulary([...input].reverse()).map((x) => x.term)).toEqual(a.map((x) => x.term));
  });
  it("order: within a source it is not alphabetical", () => {
    const names = Array.from({ length: 12 }, (_, i) => t(`term${String.fromCharCode(97 + i)}`, "terms"));
    const got = orderVocabulary(names).map((x) => x.term);
    expect(got).not.toEqual([...got].sort());
  });
  it("order: the shipped file is already in that order", async () => {
    const raw = JSON.parse(await (await import("node:fs/promises")).readFile(DEFAULT_VOCABULARY_FILE, "utf8")).terms.map((x: VocabularyTerm) => x.term);
    expect((await loadVocabulary(DEFAULT_VOCABULARY_FILE)).map((x) => x.term)).toEqual(raw);
  });
});
