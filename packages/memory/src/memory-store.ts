import { rrfMerge, RRF_K } from "./rrf.js";
import { queryTerms, tokenize } from "./terms.js";
import type { ChunkRow, ChunkStore, SearchHit, SearchParams, SourceKind } from "./types.js";

/** Measured with bge-m3 on the repo docs: answerable questions scored 0.45 to 0.65, off-topic ones 0.29 to 0.45. Wave 3 tunes this on real notes. */
export const MIN_SIMILARITY = 0.4;

export function cosine(a: number[], b: number[]): number {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += (a[i] ?? 0) * (b[i] ?? 0);
    na += (a[i] ?? 0) ** 2;
    nb += (b[i] ?? 0) ** 2;
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

/**
 * The same search as the SQL function, in memory: vector list, full-text list
 * (any query term matches, ranked by how many do), merged with RRF.
 * Used by tests and the recall eval, so the merge logic is the one that ships.
 */
export class MemoryChunkStore implements ChunkStore {
  readonly rows = new Map<string, ChunkRow>();

  async listSources(kind: SourceKind) {
    const out = new Map<string, string>();
    for (const r of this.rows.values()) if (r.kind === kind) out.set(r.sourceId, r.sourceHash);
    return out;
  }

  async replaceDocument(kind: SourceKind, sourceId: string, rows: ChunkRow[]) {
    await this.deleteDocument(kind, sourceId);
    for (const r of rows) this.rows.set(r.id, r);
  }

  async deleteDocument(kind: SourceKind, sourceId: string) {
    for (const [id, r] of this.rows) if (r.kind === kind && r.sourceId === sourceId) this.rows.delete(id);
  }

  async search({ query, embedding, limit, kinds }: SearchParams): Promise<SearchHit[]> {
    const pool = [...this.rows.values()].filter((r) => !kinds || kinds.includes(r.kind));
    const wanted = new Set(queryTerms(query));
    const vector = pool
      .map((r) => ({ r, sim: cosine(embedding, r.embedding) }))
      .filter((x) => x.sim >= MIN_SIMILARITY)
      .sort((a, b) => b.sim - a.sim)
      .slice(0, 50)
      .map((x) => x.r.id);
    const text = pool
      .map((r) => {
        const words = new Set(tokenize(`${r.title} ${r.content}`));
        const hits = [...wanted].filter((w) => words.has(w)).length;
        return { r, hits };
      })
      .filter((x) => wanted.size > 0 && x.hits > 0)
      .sort((a, b) => b.hits - a.hits)
      .slice(0, 50)
      .map((x) => x.r.id);
    return rrfMerge([vector, text], RRF_K)
      .slice(0, limit)
      .map(({ id, score }) => {
        const r = this.rows.get(id)!;
        return { id, kind: r.kind, sourceId: r.sourceId, title: r.title, ...(r.url ? { url: r.url } : {}), index: r.index, content: r.content, score };
      });
  }
}
