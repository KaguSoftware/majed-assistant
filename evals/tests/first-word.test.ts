import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { fakeOllama } from "../../apps/brain/src/testing/fakes.ts";
import { MemoryChunkStore } from "../../packages/memory/src/memory-store.ts";
import { fakeEmbedder } from "../../packages/memory/src/test-helpers.ts";
import { firstWordLine } from "../src/run/compare-runs.ts";
import { runCase } from "../src/run/run-case.ts";
import type { FrozenWorld } from "../src/run/world.ts";
import type { EvalCase } from "../src/schema.ts";

function frozenWorld(): FrozenWorld {
  const snapshotDir = mkdtempSync(join(tmpdir(), "first-word-test-"));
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

const deps = (qwenModel: string, ollama: ReturnType<typeof fakeOllama>) => ({
  frozen: frozenWorld(),
  ollama,
  claude: { run: async () => { throw new Error("no Claude"); } },
  systemPrompt: "You are a test.",
  qwenModel,
  qwenNumCtx: 8192,
  mcpUrl: "http://127.0.0.1:1/mcp",
  limits: { maxRuns: 0, maxUsd: 0 },
});

describe("eval first word", () => {
  it("eval run: the outcome records the time to the first word of the visible answer, not to the end", async () => {
    // The thinking block is stripped before it counts, so only the word after it starts the clock's stop.
    const ollama = fakeOllama([{ content: "<think>hmm</think>Hello there." }], ["qwen3:30b-a3b-instruct-2507-q4_K_M"]);
    const c = { id: "t-1", category: "calendar", request: "hi", route: "qwen" } as EvalCase;
    const outcome = await runCase(c, "qwen", deps("qwen3:30b-a3b-instruct-2507-q4_K_M", ollama));
    expect(outcome.answer).toBe("Hello there.");
    expect(typeof outcome.firstWordMs).toBe("number");
    expect(outcome.firstWordMs!).toBeLessThanOrEqual(outcome.durationMs + 5);
  });

  it("eval run: an answer with no text has null for the first word", async () => {
    const ollama = fakeOllama([{ content: "<think>only thinking</think>" }]);
    const outcome = await runCase({ id: "t-2", category: "calendar", request: "hi", route: "qwen" } as EvalCase, "qwen", deps("qwen3:8b", ollama));
    expect(outcome.firstWordMs).toBeNull();
  });

  it("eval run: the summary line gives the median and slowest first word, and says so when there are none", () => {
    expect(firstWordLine([{ firstWordMs: 1000 }, { firstWordMs: 9000 }, { firstWordMs: 2000 }, { firstWordMs: null }, {}])).toBe(
      "time to first word: median 2.0s, slowest 9.0s over 3 answers",
    );
    expect(firstWordLine([])).toBe("time to first word: no answers yet");
  });
});
