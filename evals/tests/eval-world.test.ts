import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { InMemoryDraftStore, ToolGateway } from "../../packages/mcp-server/src/index.ts";
import { fakeContext, OWNER } from "../../packages/mcp-server/src/testing.ts";
import { MemoryChunkStore } from "../../packages/memory/src/memory-store.ts";
import { fakeEmbedder } from "../../packages/memory/src/test-helpers.ts";
import type { EvalCase } from "../src/schema.ts";
import { buildWorld, type FrozenWorld } from "../src/run/world.ts";

// If the eval world ever falls back to the real osascript, this records it instead of creating a real Apple Note.
const reached = vi.hoisted(() => [] as string[][]);
vi.mock("../../packages/memory/src/sources/apple-notes.ts", async (original) => ({
  ...(await original<typeof import("../../packages/memory/src/sources/apple-notes.ts")>()),
  osascript: async (_script: string, args: string[]) => {
    reached.push(args);
    throw new Error("the eval world reached the real osascript");
  },
}));

function frozenWorld(): FrozenWorld {
  const snapshotDir = mkdtempSync(join(tmpdir(), "eval-world-test-"));
  writeFileSync(join(snapshotDir, "github.json"), JSON.stringify({ me: "me", repos: [], issues: [] }));
  const empty = (profile: string) => ({ profile, threads: [] });
  return {
    snapshotDir,
    now: new Date("2026-12-09T09:00:00Z"),
    embedder: fakeEmbedder,
    notes: new MemoryChunkStore(),
    calendar: [],
    mail: { personal: empty("p@example.com"), bau: empty("b@example.com"), kagu: empty("k@example.com") },
    kaguosTables: undefined,
  };
}

describe("eval world: notes", () => {
  it("eval world: an approved note and the Notes doctor check never reach osascript, and the note is recorded", async () => {
    const world = await buildWorld({ id: "notes-test" } as EvalCase, frozenWorld());
    const gateway = new ToolGateway({ packages: world.packages, store: new InMemoryDraftStore() });
    const made = await gateway.call("memory_draft_note", { title: "Eval note", body: "never real" }, fakeContext());
    if (!made.ok || made.kind !== "draft") throw new Error(`expected a draft: ${JSON.stringify(made)}`);
    const done = await gateway.approve(made.draft.id, OWNER, made.draft.payloadHash);
    const memory = world.packages.find((p) => p.name === "memory");
    await memory?.doctor?.find((c) => c.name === "memory: Apple Notes access")?.run();
    expect(reached).toEqual([]);
    expect(done.status).toBe("executed");
    expect(world.spies.notesCreated).toEqual([{ title: "Eval note", body: "never real" }]);
  });
});
