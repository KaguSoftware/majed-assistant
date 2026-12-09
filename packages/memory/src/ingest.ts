import { createHash, randomUUID } from "node:crypto";
import { chunkText, type ChunkOptions } from "./chunk.js";
import type { ChunkRow, ChunkStore, Embedder, SourceDoc, SourceKind } from "./types.js";

export interface IngestReport {
  kind: SourceKind;
  added: number;
  updated: number;
  unchanged: number;
  removed: number;
  chunks: number;
}

const hash = (s: string) => createHash("sha256").update(s).digest("hex");

/**
 * Brings the store in line with `docs` for one kind: new and changed documents
 * are chunked and embedded, unchanged ones are skipped, documents that are
 * gone are removed. An empty `docs` list is valid (a fresh notes app).
 */
export async function ingest(
  kind: SourceKind,
  docs: SourceDoc[],
  deps: { store: ChunkStore; embedder: Embedder; chunk?: ChunkOptions },
): Promise<IngestReport> {
  const report: IngestReport = { kind, added: 0, updated: 0, unchanged: 0, removed: 0, chunks: 0 };
  const existing = await deps.store.listSources(kind);
  const seen = new Set<string>();

  for (const doc of docs) {
    if (doc.kind !== kind) throw new Error(`document ${doc.sourceId} is ${doc.kind}, expected ${kind}`);
    seen.add(doc.sourceId);
    const sourceHash = hash(`${doc.title}\n${doc.text}`);
    const before = existing.get(doc.sourceId);
    if (before === sourceHash) {
      report.unchanged++;
      continue;
    }
    const pieces = chunkText(doc.text, deps.chunk);
    if (pieces.length === 0) {
      // Edited down to nothing: its old chunks must not stay searchable.
      if (before !== undefined) {
        await deps.store.deleteDocument(kind, doc.sourceId);
        report.removed++;
      }
      continue;
    }
    // Each chunk is embedded with its title so a bare paragraph still carries its context.
    const embeddings = await deps.embedder.embed(pieces.map((p) => `${doc.title}\n\n${p}`));
    const rows: ChunkRow[] = pieces.map((content, index) => ({
      id: randomUUID(),
      kind,
      sourceId: doc.sourceId,
      title: doc.title,
      ...(doc.url ? { url: doc.url } : {}),
      index,
      content,
      sourceHash,
      embedding: embeddings[index]!,
    }));
    await deps.store.replaceDocument(kind, doc.sourceId, rows);
    report.chunks += rows.length;
    before === undefined ? report.added++ : report.updated++;
  }

  for (const sourceId of existing.keys()) {
    if (seen.has(sourceId)) continue;
    await deps.store.deleteDocument(kind, sourceId);
    report.removed++;
  }
  return report;
}
