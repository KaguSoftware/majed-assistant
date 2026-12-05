import { describe, expect, it } from "vitest";
import { SupabaseChunkStore } from "./supabase-store.js";
import type { ChunkRow } from "./types.js";

interface Call { url: string; method: string; headers: Record<string, string>; body: unknown }

function setup(respond: (c: Call) => Response) {
  const calls: Call[] = [];
  const store = new SupabaseChunkStore({
    url: "https://proj.supabase.co/",
    anonKey: "anon-key",
    accessToken: async () => "majed-session-token",
    fetch: async (input, init) => {
      const call: Call = { url: String(input), method: init?.method ?? "GET", headers: init?.headers as Record<string, string>, body: init?.body ? JSON.parse(String(init.body)) : undefined };
      calls.push(call);
      return respond(call);
    },
  });
  return { store, calls };
}

const row: ChunkRow = { id: "11111111-1111-4111-8111-111111111111", kind: "apple_notes", sourceId: "n/1", title: "T", index: 0, content: "hello", sourceHash: "h", embedding: [0.5, 0.25] };

describe("supabase chunk store", () => {
  it("supabase store: uses Majed's session token and the assistant schema, never a service role key", async () => {
    const { store, calls } = setup(() => new Response("[]"));
    await store.listSources("apple_notes");
    expect(calls[0]!.headers.authorization).toBe("Bearer majed-session-token");
    expect(calls[0]!.headers["Accept-Profile"]).toBe("assistant");
    expect(calls[0]!.url.startsWith("https://proj.supabase.co/rest/v1/note_chunks")).toBe(true);
  });

  it("supabase store: replacing a document deletes the old chunks, then inserts the new ones with a vector literal", async () => {
    const { store, calls } = setup(() => new Response(null, { status: 204 }));
    await store.replaceDocument("apple_notes", "n/1", [row]);
    expect(calls.map((c) => c.method)).toEqual(["DELETE", "POST"]);
    expect(calls[0]!.url).toContain("source_id=eq.n%2F1");
    expect(calls[0]!.headers["Content-Profile"]).toBe("assistant");
    expect((calls[1]!.body as { embedding: string }[])[0]!.embedding).toBe("[0.5,0.25]");
  });

  it("supabase store: search calls the RRF function with k 60 and the query terms, not stopwords", async () => {
    const { store, calls } = setup(() => new Response(JSON.stringify([
      { id: "a", kind: "repo_readme", source_id: "/r/README.md", title: "R", url: "file:///r/README.md", chunk_index: 2, content: "c", score: 0.03 },
    ])));
    const hits = await store.search({ query: "What did we decide for the SmartFil proposal?", embedding: [1, 0], limit: 5 });
    const body = calls[0]!.body as { query_terms: string[]; rrf_k: number; match_count: number };
    expect(calls[0]!.url).toContain("/rpc/search_note_chunks");
    expect(body).toMatchObject({ rrf_k: 60, min_similarity: 0.4, match_count: 5, query_terms: ["decide", "smartfil", "proposal"] });
    expect(hits[0]).toMatchObject({ sourceId: "/r/README.md", url: "file:///r/README.md", index: 2 });
  });

  it("supabase store: a malformed response is refused instead of trusted", async () => {
    const { store } = setup(() => new Response(JSON.stringify([{ id: 1 }])));
    await expect(store.search({ query: "x y", embedding: [1], limit: 3 })).rejects.toThrow();
  });

  it("supabase store: an HTTP error names the call but not the data", async () => {
    const { store } = setup(() => new Response("secret body", { status: 401 }));
    await expect(store.listSources("apple_notes")).rejects.toThrow(/status 401$/);
  });
});
