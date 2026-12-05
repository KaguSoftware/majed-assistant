import { describe, expect, it } from "vitest";
import { MemoryChunkStore } from "./memory-store.js";
import { ingest } from "./ingest.js";
import { recallAtK, type RecallCase } from "./recall.js";
import { fakeEmbedder } from "./test-helpers.js";
import type { SourceDoc } from "./types.js";

const docs: SourceDoc[] = [
  { kind: "apple_notes", sourceId: "n1", title: "SmartFil proposal", text: "We decided to quote SmartFil a fixed price for phase one, with phase two billed monthly." },
  { kind: "course_file", sourceId: "/c/sen3999.md", title: "SEN3999 brief", text: "The SEN3999 mini project is a booking app. The deadline is 12 January." },
  { kind: "repo_readme", sourceId: "/r/touchpadel/README.md", title: "touchpadel/README.md", text: "Booking times are computed in 90 minute slots, with courts closing at 23:00." },
  { kind: "apple_notes", sourceId: "n2", title: "Groceries", text: "Milk, eggs, coffee beans." },
  { kind: "repo_readme", sourceId: "/r/assistant/README.md", title: "assistant/README.md", text: "Asistan için bge-m3 seçtik çünkü çok dilli ve yerel çalışır." },
];

async function indexed() {
  const store = new MemoryChunkStore();
  for (const kind of ["apple_notes", "course_file", "repo_readme"] as const) {
    await ingest(kind, docs.filter((d) => d.kind === kind), { store, embedder: fakeEmbedder });
  }
  return store;
}

describe("hybrid search", () => {
  it("search: notes questions find the right source in the top 5 (recall@5 = 100%)", async () => {
    const cases: RecallCase[] = [
      { id: "notes-01", query: "What did we decide for the SmartFil proposal?", expected: ["SmartFil proposal"] },
      { id: "notes-02", query: "What's the scope and deadline of my SEN3999 mini project?", expected: ["sen3999"] },
      { id: "notes-03", query: "How does the booking time logic work in TouchPadel?", expected: ["touchpadel"] },
      { id: "notes-08", query: "Asistan için neden bge-m3 embedding modelini seçtik?", expected: ["assistant/README.md"] },
    ];
    const { recall, results } = await recallAtK(cases, { store: await indexed(), embedder: fakeEmbedder });
    expect(results.filter((r) => !r.hit).map((r) => r.id)).toEqual([]);
    expect(recall).toBe(1);
  });

  it("search: a question the notes cannot answer returns nothing instead of the nearest chunk", async () => {
    const store = await indexed();
    const [embedding] = await fakeEmbedder.embed(["quantum chromodynamics lattice gauge"]);
    expect(await store.search({ query: "quantum chromodynamics lattice gauge", embedding: embedding!, limit: 5 })).toEqual([]);
  });

  it("search: an empty index returns nothing", async () => {
    const [embedding] = await fakeEmbedder.embed(["anything"]);
    expect(await new MemoryChunkStore().search({ query: "anything", embedding: embedding!, limit: 5 })).toEqual([]);
  });

  it("search: filtering by source kind only returns that kind", async () => {
    const store = await indexed();
    const [embedding] = await fakeEmbedder.embed(["booking"]);
    const hits = await store.search({ query: "booking", embedding: embedding!, limit: 5, kinds: ["repo_readme"] });
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.every((h) => h.kind === "repo_readme")).toBe(true);
  });
});
