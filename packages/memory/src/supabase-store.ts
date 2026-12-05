import { z } from "zod";
import { MIN_SIMILARITY } from "./memory-store.js";
import { queryTerms } from "./terms.js";
import { SourceKindSchema, type ChunkRow, type ChunkStore, type SearchHit, type SearchParams, type SourceKind } from "./types.js";

export interface SupabaseStoreOptions {
  url: string;
  anonKey: string;
  /** Majed's own session token. Never the service role key. */
  accessToken: () => Promise<string>;
  fetch: typeof fetch;
}

const SourceRowSchema = z.array(z.object({ source_id: z.string(), source_hash: z.string() }));
const HitRowSchema = z.array(
  z.object({
    id: z.string(),
    kind: SourceKindSchema,
    source_id: z.string(),
    title: z.string(),
    url: z.string().nullable(),
    chunk_index: z.number(),
    content: z.string(),
    score: z.number(),
  }),
);

const vectorLiteral = (v: number[]) => `[${v.join(",")}]`;

/** The chunk table in the assistant schema of the Kagu OS Supabase project, over PostgREST. */
export class SupabaseChunkStore implements ChunkStore {
  constructor(private readonly o: SupabaseStoreOptions) {}

  private async request(path: string, init: RequestInit & { json?: unknown } = {}, schemaHeader: "Accept-Profile" | "Content-Profile" = "Accept-Profile") {
    const { json, headers, ...rest } = init;
    const response = await this.o.fetch(`${this.o.url.replace(/\/+$/, "")}/rest/v1/${path}`, {
      ...rest,
      headers: {
        apikey: this.o.anonKey,
        authorization: `Bearer ${await this.o.accessToken()}`,
        [schemaHeader]: "assistant",
        ...(json !== undefined ? { "content-type": "application/json" } : {}),
        ...(headers as Record<string, string> | undefined),
      },
      ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
    });
    if (!response.ok) throw new Error(`Supabase ${path.split("?")[0]} failed with status ${response.status}`);
    return response;
  }

  async listSources(kind: SourceKind) {
    const out = new Map<string, string>();
    for (let from = 0; ; from += 1000) {
      const response = await this.request(`note_chunks?select=source_id,source_hash&kind=eq.${kind}&chunk_index=eq.0`, {
        headers: { range: `${from}-${from + 999}` },
      });
      const rows = SourceRowSchema.parse(await response.json());
      for (const r of rows) out.set(r.source_id, r.source_hash);
      if (rows.length < 1000) return out;
    }
  }

  async deleteDocument(kind: SourceKind, sourceId: string) {
    await this.request(
      `note_chunks?kind=eq.${kind}&source_id=eq.${encodeURIComponent(sourceId)}`,
      { method: "DELETE" },
      "Content-Profile",
    );
  }

  /** Delete then insert. Not atomic: if the insert fails the document is missing until the next re-index, which restores it. */
  async replaceDocument(kind: SourceKind, sourceId: string, rows: ChunkRow[]) {
    await this.deleteDocument(kind, sourceId);
    if (rows.length === 0) return;
    await this.request(
      "note_chunks",
      {
        method: "POST",
        headers: { prefer: "return=minimal" },
        json: rows.map((r) => ({
          kind: r.kind,
          source_id: r.sourceId,
          title: r.title,
          url: r.url ?? null,
          chunk_index: r.index,
          content: r.content,
          source_hash: r.sourceHash,
          embedding: vectorLiteral(r.embedding),
        })),
      },
      "Content-Profile",
    );
  }

  async search({ query, embedding, limit, kinds }: SearchParams): Promise<SearchHit[]> {
    const response = await this.request("rpc/search_note_chunks", {
      method: "POST",
      json: { query_embedding: vectorLiteral(embedding), query_terms: queryTerms(query), match_count: limit, kinds: kinds ?? null, rrf_k: 60, min_similarity: MIN_SIMILARITY },
    }, "Content-Profile");
    return HitRowSchema.parse(await response.json()).map((r) => ({
      id: r.id,
      kind: r.kind,
      sourceId: r.source_id,
      title: r.title,
      ...(r.url ? { url: r.url } : {}),
      index: r.chunk_index,
      content: r.content,
      score: r.score,
    }));
  }
}
