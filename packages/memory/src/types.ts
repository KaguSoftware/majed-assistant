import { z } from "zod";

export const SOURCE_KINDS = ["apple_notes", "course_file", "repo_readme"] as const;
export const SourceKindSchema = z.enum(SOURCE_KINDS);
export type SourceKind = z.infer<typeof SourceKindSchema>;

/** One document from a source, before chunking. */
export interface SourceDoc {
  kind: SourceKind;
  /** Stable id within the kind: note id, file path, README path. */
  sourceId: string;
  title: string;
  /** Where Majed can open it: a file path or URL. Optional for Apple Notes. */
  url?: string;
  text: string;
}

export const EMBEDDING_DIMS = 1024;

export interface ChunkRow {
  id: string;
  kind: SourceKind;
  sourceId: string;
  title: string;
  url?: string;
  index: number;
  content: string;
  /** Hash of the whole source document, to skip unchanged documents. */
  sourceHash: string;
  embedding: number[];
}

export interface SearchHit {
  id: string;
  kind: SourceKind;
  sourceId: string;
  title: string;
  url?: string;
  index: number;
  content: string;
  score: number;
}

export interface SearchParams {
  query: string;
  embedding: number[];
  limit: number;
  kinds?: SourceKind[];
}

/** Where chunks live. Supabase in production, in memory in tests. */
export interface ChunkStore {
  /** sourceId -> sourceHash for everything stored under this kind. */
  listSources(kind: SourceKind): Promise<Map<string, string>>;
  /** Replaces all chunks of one document. */
  replaceDocument(kind: SourceKind, sourceId: string, rows: ChunkRow[]): Promise<void>;
  deleteDocument(kind: SourceKind, sourceId: string): Promise<void>;
  /** Hybrid search: vector and full-text lists merged with RRF at k = 60. */
  search(params: SearchParams): Promise<SearchHit[]>;
}

export interface Embedder {
  embed(texts: string[]): Promise<number[][]>;
}
