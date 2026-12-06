import { describe, expect, it } from "vitest";
import { chunkText } from "./chunk.js";

describe("chunkText", () => {
  it("chunk: empty and whitespace text gives no chunks", () => {
    expect(chunkText("")).toEqual([]);
    expect(chunkText("  \n\n ")).toEqual([]);
  });

  it("chunk: short text stays one chunk", () => {
    expect(chunkText("Decision: go with fixed price.")).toEqual(["Decision: go with fixed price."]);
  });

  it("chunk: long text splits, every chunk fits the size, and neighbours overlap", () => {
    const text = Array.from({ length: 40 }, (_, i) => `Sentence number ${i} says something useful about the project.`).join(" ");
    const chunks = chunkText(text, { size: 300, overlap: 60 });
    expect(chunks.length).toBeGreaterThan(3);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(300);
    for (let i = 1; i < chunks.length; i++) {
      const tail = chunks[i - 1]!.slice(-40);
      const probe = tail.split(" ").slice(1, 4).join(" ");
      expect(chunks[i]!.includes(probe), `chunk ${i} does not overlap chunk ${i - 1}`).toBe(true);
    }
  });

  it("chunk: nothing is lost, every sentence appears in some chunk", () => {
    const sentences = Array.from({ length: 30 }, (_, i) => `Fact ${i} is recorded here.`);
    const chunks = chunkText(sentences.join(" "), { size: 200, overlap: 40 });
    for (const s of sentences) expect(chunks.some((c) => c.includes(s)), s).toBe(true);
  });

  it("chunk: text with no spaces still terminates", () => {
    expect(chunkText("x".repeat(1000), { size: 100, overlap: 20 }).length).toBeGreaterThan(5);
  });

  it("chunk: Arabic text splits on its question mark and keeps its text", () => {
    const text = Array.from({ length: 30 }, (_, i) => `أين تتم المعالجة رقم ${i}؟ تتم محلياً على الجهاز.`).join(" ");
    const chunks = chunkText(text, { size: 200, overlap: 40 });
    expect(chunks.length).toBeGreaterThan(2);
    expect(chunks.join(" ")).toContain("رقم 29");
  });

  it("chunk: NUL bytes and lone surrogates are removed so the text can be stored", () => {
    expect(chunkText("he\u0000llo wor\ud800ld")).toEqual(["hello wor\ufffdld"]);
  });

  it("chunk: rejects an overlap that would not make progress", () => {
    expect(() => chunkText("a".repeat(500), { size: 100, overlap: 80 })).toThrow();
  });
});
