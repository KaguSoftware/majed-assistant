import { EMBEDDING_DIMS, type Embedder } from "./types.js";
import { tokenize } from "./terms.js";

/** A deterministic stand-in for bge-m3: hashes words into a 1024-dimension bag-of-words vector. */
export const fakeEmbedder: Embedder = {
  async embed(texts) {
    return texts.map((text) => {
      const v = new Array<number>(EMBEDDING_DIMS).fill(0);
      for (const word of tokenize(text)) {
        let h = 2166136261;
        for (const ch of word) h = Math.imul(h ^ ch.codePointAt(0)!, 16777619) >>> 0;
        v[h % EMBEDDING_DIMS]! += 1;
      }
      return v;
    });
  },
};
