import { z } from "zod";
import { EMBEDDING_DIMS, type Embedder } from "./types.js";

export const EMBEDDING_MODEL = "bge-m3";

const ResponseSchema = z.object({ embeddings: z.array(z.array(z.number())) });

/** bge-m3 through a local Ollama. Text never leaves the Mac. */
export function ollamaEmbedder(options: { host: string; fetch: typeof fetch; model?: string; batchSize?: number }): Embedder {
  const host = options.host.replace(/\/+$/, "");
  const model = options.model ?? EMBEDDING_MODEL;
  const batchSize = options.batchSize ?? 16;
  return {
    async embed(texts) {
      const out: number[][] = [];
      for (let i = 0; i < texts.length; i += batchSize) {
        const batch = texts.slice(i, i + batchSize);
        const response = await options.fetch(`${host}/api/embed`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model, input: batch }),
        });
        if (!response.ok) throw new Error(`Ollama embed failed with status ${response.status}. Is ${model} pulled?`);
        const parsed = ResponseSchema.parse(await response.json());
        if (parsed.embeddings.length !== batch.length) throw new Error("Ollama returned the wrong number of embeddings");
        for (const e of parsed.embeddings) {
          if (e.length !== EMBEDDING_DIMS) throw new Error(`Expected ${EMBEDDING_DIMS} dimensions, got ${e.length}`);
          out.push(e);
        }
      }
      return out;
    },
  };
}
