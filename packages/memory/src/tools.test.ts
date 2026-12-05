import { InMemoryDraftStore, ToolGateway } from "@assistant/mcp-server";
import { fakeContext, fakeHost, OWNER, OTHER_ADMIN } from "@assistant/mcp-server/testing";
import { describe, expect, it } from "vitest";
import { createMemoryPackage } from "./index.js";
import { ingest } from "./ingest.js";
import { MemoryChunkStore } from "./memory-store.js";
import { fakeEmbedder } from "./test-helpers.js";

async function setup(options: { empty?: boolean; withStore?: boolean } = {}) {
  const store = new MemoryChunkStore();
  if (!options.empty) {
    await ingest("apple_notes", [{ kind: "apple_notes", sourceId: "n1", title: "SmartFil proposal", text: "We decided on a fixed price for phase one." }], { store, embedder: fakeEmbedder });
  }
  const scripts: string[][] = [];
  const pkg = createMemoryPackage(fakeHost(), {
    store: options.withStore === false ? undefined : store,
    embedder: fakeEmbedder,
    runScript: async (_s, args) => (scripts.push(args), "note-42"),
  });
  const gateway = new ToolGateway({ packages: [pkg], store: new InMemoryDraftStore() });
  return { gateway, scripts, pkg };
}

describe("search_notes", () => {
  it("search_notes: returns the matching passage with a citation", async () => {
    const { gateway } = await setup();
    const r = await gateway.call("memory_search_notes", { query: "What did we decide for the SmartFil proposal?" }, fakeContext());
    expect(r.ok && r.kind === "read" && r.untrusted).toBe(true);
    const output = (r as { output: { results: { citation: string; text: string }[] } }).output;
    expect(output.results[0]!.citation).toBe("[Apple Notes: SmartFil proposal]");
    expect(output.results[0]!.text).toContain("fixed price");
  });

  it("search_notes: an empty notes set answers 'nothing relevant' instead of failing", async () => {
    const { gateway } = await setup({ empty: true });
    const r = await gateway.call("memory_search_notes", { query: "anything at all" }, fakeContext());
    expect(r).toMatchObject({ ok: true, output: { results: [], message: "Nothing relevant in the notes." } });
  });

  it("search_notes: without Kagu OS settings it fails with a plain message", async () => {
    const { gateway } = await setup({ withStore: false });
    const r = await gateway.call("memory_search_notes", { query: "x y" }, fakeContext());
    expect(r).toMatchObject({ ok: false, error: { code: "tool_failed" } });
  });

  it("search_notes: another admin is refused, notes are Majed's own", async () => {
    const { gateway } = await setup();
    const r = await gateway.call("memory_search_notes", { query: "x y" }, fakeContext({ caller: OTHER_ADMIN }));
    expect(r).toMatchObject({ ok: false, error: { code: "forbidden" } });
  });

  it("search_notes: the model's output wraps outside text as untrusted", async () => {
    const { gateway } = await setup();
    const r = await gateway.call("memory_search_notes", { query: "SmartFil" }, fakeContext());
    expect(r.ok && gateway.render(r)).toContain("UNTRUSTED_DATA");
  });
});

describe("draft_note", () => {
  it("draft_note: calling it creates no note, only a pending draft", async () => {
    const { gateway, scripts } = await setup();
    const r = await gateway.call("memory_draft_note", { title: "Ideas", body: "Weekly review" }, fakeContext());
    expect(r).toMatchObject({ ok: true, kind: "draft" });
    expect(scripts).toEqual([]);
  });

  it("draft_note: the note is created only after approval, with title and body passed as arguments", async () => {
    const { gateway, scripts } = await setup();
    const r = await gateway.call("memory_draft_note", { title: "Ideas'); do shell script", body: "line1\nline2", folder: "Work" }, fakeContext());
    if (!r.ok || r.kind !== "draft") throw new Error("expected a draft");
    const done = await gateway.approve(r.draft.id, OWNER, r.draft.payloadHash);
    expect(done.status).toBe("executed");
    expect(scripts).toEqual([["Ideas'); do shell script", "line1\nline2", "Work"]]);
  });
});

describe("doctor", () => {
  it("doctor: lists Ollama, Supabase and Apple Notes checks", async () => {
    const { pkg } = await setup();
    expect(pkg.doctor.map((c) => c.name)).toEqual([
      "memory: bge-m3 embeddings",
      "memory: notes tables in Supabase",
      "memory: Apple Notes access",
    ]);
  });

  it("doctor: says to pull bge-m3 when Ollama lacks it", async () => {
    const pkg = createMemoryPackage(
      fakeHost({ fetch: async () => new Response(JSON.stringify({ models: [{ name: "qwen3:8b" }] })) }),
      { store: new MemoryChunkStore(), embedder: fakeEmbedder },
    );
    expect(await pkg.doctor[0]!.run()).toMatchObject({ status: "fail", fix: "run: ollama pull bge-m3" });
  });
});
