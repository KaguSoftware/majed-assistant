import type { ChunkStore, Embedder, SourceKind } from "./types.js";

export interface RecallCase {
  id: string;
  query: string;
  /** Any chunk whose source id, title or url contains one of these counts as the right one. */
  expected: string[];
}

export interface RecallResult {
  id: string;
  hit: boolean;
  rank: number | null;
}

/** recall@k: the share of cases where an expected source appears in the top k results. */
export async function recallAtK(
  cases: RecallCase[],
  deps: { store: ChunkStore; embedder: Embedder; k?: number; kinds?: SourceKind[] },
): Promise<{ recall: number; results: RecallResult[] }> {
  const k = deps.k ?? 5;
  const results: RecallResult[] = [];
  for (const c of cases) {
    const [embedding] = await deps.embedder.embed([c.query]);
    const hits = await deps.store.search({ query: c.query, embedding: embedding!, limit: k, ...(deps.kinds ? { kinds: deps.kinds } : {}) });
    const index = hits.findIndex((h) => c.expected.some((e) => `${h.sourceId} ${h.title} ${h.url ?? ""}`.includes(e)));
    results.push({ id: c.id, hit: index !== -1, rank: index === -1 ? null : index + 1 });
  }
  return { recall: results.length ? results.filter((r) => r.hit).length / results.length : 0, results };
}
