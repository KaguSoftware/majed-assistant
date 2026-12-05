/** Reciprocal rank fusion. Each list is ordered best first; a document scores 1 / (k + rank) in every list it is in. */
export const RRF_K = 60;

export interface Fused {
  id: string;
  score: number;
}

export function rrfMerge(lists: readonly (readonly string[])[], k: number = RRF_K): Fused[] {
  const scores = new Map<string, number>();
  for (const list of lists) {
    const seen = new Set<string>();
    list.forEach((id, index) => {
      if (seen.has(id)) return;
      seen.add(id);
      scores.set(id, (scores.get(id) ?? 0) + 1 / (k + index + 1));
    });
  }
  return [...scores].map(([id, score]) => ({ id, score })).sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
}
