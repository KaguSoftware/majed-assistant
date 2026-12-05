import type { HostServices } from "@assistant/mcp-server";
import { ollamaEmbedder } from "./embed.js";
import { SupabaseChunkStore } from "./supabase-store.js";
import type { ChunkStore, Embedder } from "./types.js";

export const DEFAULT_OLLAMA_HOST = "http://127.0.0.1:11434";

export function embedderFromHost(host: HostServices): Embedder {
  return ollamaEmbedder({ host: host.env("OLLAMA_HOST") ?? DEFAULT_OLLAMA_HOST, fetch: host.fetch });
}

/** Undefined when Kagu OS is not configured; callers report that as a failed tool call. */
export function storeFromHost(host: HostServices): ChunkStore | undefined {
  const url = host.env("KAGUOS_SUPABASE_URL");
  const anonKey = host.env("KAGUOS_SUPABASE_ANON_KEY");
  if (!url || !anonKey) return undefined;
  return new SupabaseChunkStore({ url, anonKey, accessToken: () => host.kaguos.accessToken(), fetch: host.fetch });
}
