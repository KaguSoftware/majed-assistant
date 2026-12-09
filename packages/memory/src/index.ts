import {
  defineDraftTool,
  defineReadTool,
  type DoctorResult,
  type HostServices,
  type ToolPackageFactory,
} from "@assistant/mcp-server";
import { z } from "zod";
import { EMBEDDING_MODEL } from "./embed.js";
import { reindexAll, pathList } from "./reindex.js";
import { countAppleNotes, createAppleNote, osascript, type RunScript } from "./sources/apple-notes.js";
import { DEFAULT_OLLAMA_HOST, embedderFromHost, storeFromHost } from "./stores.js";
import { SOURCE_KINDS, SourceKindSchema, type ChunkStore, type Embedder, type SearchHit } from "./types.js";

export { chunkText } from "./chunk.js";
export { rrfMerge, RRF_K } from "./rrf.js";
export { MemoryChunkStore } from "./memory-store.js";
export { ingest } from "./ingest.js";
export { reindexAll } from "./reindex.js";
export type { ChunkStore, Embedder } from "./types.js";

const KIND_LABEL = { apple_notes: "Apple Notes", course_file: "Course file", repo_readme: "Repo README" } as const;

export interface MemoryDeps {
  store?: ChunkStore | undefined;
  embedder?: Embedder;
  runScript?: RunScript;
}

const ResultSchema = z.object({
  citation: z.string(),
  title: z.string(),
  source: SourceKindSchema,
  location: z.string().optional(),
  text: z.string(),
  score: z.number(),
});

function cite(hit: SearchHit) {
  return {
    citation: `[${KIND_LABEL[hit.kind]}: ${hit.title}]`,
    title: hit.title,
    source: hit.kind,
    ...(hit.url ? { location: hit.url } : {}),
    text: hit.content,
    score: hit.score,
  };
}

export function createMemoryPackage(host: HostServices, deps: MemoryDeps = {}) {
  const embedder = deps.embedder ?? embedderFromHost(host);
  const store = "store" in deps ? deps.store : storeFromHost(host);
  const runScript = deps.runScript ?? osascript;

  const searchNotes = defineReadTool({
    name: "memory_search_notes",
    description:
      "Searches Majed's Apple Notes, course files and repo READMEs and returns the best matching passages, each with a citation. " +
      "Use for questions about his notes, projects, proposals and coursework. Answer only from the returned text and cite the citation " +
      "of every passage you use. If results is empty, say the notes have nothing on it and suggest asking Claude; do not guess.",
    audience: "owner",
    privacy: "standard",
    // Course files and READMEs can contain text written by other people.
    untrusted: true,
    egress: false,
    input: z.object({
      query: z.string().min(1).max(500),
      limit: z.number().int().min(1).max(10).default(5),
      sources: z.array(SourceKindSchema).min(1).optional(),
    }),
    output: z.object({ results: z.array(ResultSchema), message: z.string().optional() }),
    async run(input) {
      if (!store) throw new Error("Notes search is not set up: Kagu OS settings are missing. Run pnpm run doctor.");
      const [embedding] = await embedder.embed([input.query]);
      const hits = await store.search({
        query: input.query,
        embedding: embedding!,
        limit: input.limit,
        ...(input.sources ? { kinds: input.sources } : {}),
      });
      return hits.length === 0
        ? { results: [], message: "Nothing relevant in the notes." }
        : { results: hits.map(cite) };
    },
  });

  const draftNote = defineDraftTool({
    name: "memory_draft_note",
    description:
      "Drafts a new Apple Note for Majed to approve. Nothing is created until he approves. " +
      "Use when he asks to save, write down or remember something as a note.",
    audience: "owner",
    privacy: "standard",
    input: z.object({
      title: z.string().min(1).max(200),
      body: z.string().min(1).max(20_000),
      folder: z.string().min(1).max(100).optional(),
    }),
    payload: z.object({
      title: z.string().min(1).max(200),
      body: z.string().min(1).max(20_000),
      folder: z.string().min(1).max(100).optional(),
    }),
    result: z.object({ noteId: z.string() }),
    async prepare(input) {
      return { title: input.title, body: input.body, ...(input.folder ? { folder: input.folder } : {}) };
    },
    preview: (p) => ({
      title: `New note: ${p.title}`,
      body: p.body,
      fields: [{ label: "Folder", value: p.folder ?? "Notes (default)" }],
    }),
    async execute(payload) {
      return { noteId: await createAppleNote(payload, runScript) };
    },
  });

  const ok = (detail: string): DoctorResult => ({ status: "ok", detail });
  const fail = (detail: string, fix: string): DoctorResult => ({ status: "fail", detail, fix });

  return {
    name: "memory",
    tools: [searchNotes, draftNote],
    doctor: [
      {
        name: `memory: ${EMBEDDING_MODEL} embeddings`,
        async run() {
          const ollama = (host.env("OLLAMA_HOST") ?? DEFAULT_OLLAMA_HOST).replace(/\/+$/, "");
          try {
            const response = await host.fetch(`${ollama}/api/tags`);
            const data = z.object({ models: z.array(z.object({ name: z.string() })) }).parse(await response.json());
            return data.models.some((m) => m.name.startsWith(EMBEDDING_MODEL))
              ? ok(`${EMBEDDING_MODEL} is pulled`)
              : fail(`${EMBEDDING_MODEL} is not pulled`, `run: ollama pull ${EMBEDDING_MODEL}`);
          } catch {
            return fail("could not reach Ollama", "install Ollama from ollama.com and start it");
          }
        },
      },
      {
        name: "memory: notes tables in Supabase",
        async run() {
          if (!store) return fail("Kagu OS settings are missing", "set KAGUOS_SUPABASE_URL and KAGUOS_SUPABASE_ANON_KEY in .env.local");
          try {
            await store.listSources("apple_notes");
            return ok("assistant.note_chunks is reachable");
          } catch (error) {
            return fail(
              error instanceof Error ? error.message : "could not read note_chunks",
              "apply packages/memory/sql/0002_note_chunks.sql with Majed's OK, and run: pnpm run login",
            );
          }
        },
      },
      {
        name: "memory: Apple Notes access",
        async run() {
          try {
            return ok(`Notes is readable (${await countAppleNotes(runScript)} notes)`);
          } catch {
            return fail("cannot read Apple Notes", "allow your terminal to control Notes in System Settings > Privacy & Security > Automation");
          }
        },
      },
    ],
  };
}

export const createToolPackage: ToolPackageFactory = (host) => createMemoryPackage(host);

export { pathList, reindexAll as reindex };
export { SOURCE_KINDS };
