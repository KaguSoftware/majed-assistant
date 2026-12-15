import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readVocabulary, topTerms, VocabularyError, type Vocabulary } from "./vocabulary.js";

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "vocab-voice-"));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

const term = (name: string, priority: number) => ({ term: name, spoken: [name.toLowerCase()], heardAs: [], source: "repo" as const, priority });
const sample: Vocabulary = { version: 1, generatedAt: "2026-12-15T10:00:00.000Z", terms: [term("A", 90), term("B", 80), term("C", 70)] };

describe("vocabulary reader", () => {
  it("vocabulary reader: a missing file is an empty vocabulary, not a throw", async () => {
    const v = await readVocabulary(path.join(dir, "nope.json"));
    expect(v.terms).toEqual([]);
  });
  it("vocabulary reader: a valid file is returned as written", async () => {
    const file = path.join(dir, "ok.json");
    await writeFile(file, JSON.stringify(sample));
    expect(await readVocabulary(file)).toEqual(sample);
  });
  it("vocabulary reader: invalid JSON throws a VocabularyError", async () => {
    const file = path.join(dir, "bad.json");
    await writeFile(file, "{nope");
    await expect(readVocabulary(file)).rejects.toBeInstanceOf(VocabularyError);
  });
  it("vocabulary reader: a term with no spoken form throws a VocabularyError", async () => {
    const file = path.join(dir, "shape.json");
    await writeFile(file, JSON.stringify({ ...sample, terms: [{ ...term("A", 1), spoken: [] }] }));
    await expect(readVocabulary(file)).rejects.toBeInstanceOf(VocabularyError);
  });
  it("vocabulary reader: a priority over 100 throws a VocabularyError", async () => {
    const file = path.join(dir, "prio.json");
    await writeFile(file, JSON.stringify({ ...sample, terms: [term("A", 101)] }));
    await expect(readVocabulary(file)).rejects.toBeInstanceOf(VocabularyError);
  });
  it("vocabulary reader: topTerms sorts by priority itself when the file order is wrong", () => {
    const shuffled: Vocabulary = { ...sample, terms: [term("C", 70), term("A", 90), term("B", 80)] };
    expect(topTerms(shuffled, 2).map((t) => t.term)).toEqual(["A", "B"]);
  });
  it("vocabulary reader: topTerms keeps the file's order for equal priorities", () => {
    const tied: Vocabulary = { ...sample, terms: [term("B", 80), term("A", 80), term("C", 80)] };
    expect(topTerms(tied, 3).map((t) => t.term)).toEqual(["B", "A", "C"]);
  });
  it("vocabulary reader: an uppercase spoken form throws a VocabularyError", async () => {
    const file = path.join(dir, "case.json");
    await writeFile(file, JSON.stringify({ ...sample, terms: [{ ...term("A", 1), spoken: ["Touch Padel"] }] }));
    await expect(readVocabulary(file)).rejects.toBeInstanceOf(VocabularyError);
  });
  it("vocabulary reader: topTerms returns the first n and tolerates n larger than the list", () => {
    expect(topTerms(sample, 2).map((t) => t.term)).toEqual(["A", "B"]);
    expect(topTerms(sample, 99)).toHaveLength(3);
    expect(topTerms(sample, 0)).toEqual([]);
  });
});
