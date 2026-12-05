import { describeToolContract, fakeHost } from "@assistant/mcp-server/testing";
import { createMemoryPackage } from "./index.js";
import { MemoryChunkStore } from "./memory-store.js";
import { fakeEmbedder } from "./test-helpers.js";

describeToolContract(
  () => createMemoryPackage(fakeHost(), { store: new MemoryChunkStore(), embedder: fakeEmbedder, runScript: async () => "note-id" }),
  {
    samples: {
      memory_search_notes: { query: "SmartFil proposal decision" },
      memory_draft_note: { title: "Ideas", body: "Try a weekly review." },
    },
  },
);
