import { describe, expect, it } from "vitest";
import { createOllamaClient } from "./ollama.js";
import { isOffloadCommand, judgeMemory, modelMemoryGb, parseKeepAlive, parseVmStat } from "./model-memory.js";
import { ollamaHttp } from "./testing/fakes.js";
import { testBrain } from "./testing/fakes.js";

const GB = 1024 ** 3;

describe("keep-alive", () => {
  it("keep-alive: reads minutes, hours, seconds, plain numbers and never-unload", () => {
    expect(parseKeepAlive("5m")).toBe(300);
    expect(parseKeepAlive("1h30m")).toBe(5400);
    expect(parseKeepAlive("90s")).toBe(90);
    expect(parseKeepAlive("120")).toBe(120);
    expect(parseKeepAlive("-1")).toBe(Infinity);
    expect(parseKeepAlive("soon")).toBeUndefined();
    expect(parseKeepAlive("5 minutes")).toBeUndefined();
  });
});

describe("memory guard", () => {
  it("memory guard: sizes the 30B at 20 GB and the 8B at 7 GB", () => {
    expect(modelMemoryGb("qwen3:30b-a3b")).toBe(20);
    expect(modelMemoryGb("qwen3:8b")).toBe(7);
  });

  it("memory guard: refuses to load the 30B with 12 GB free and says how much it needs", () => {
    const verdict = judgeMemory("qwen3:30b-a3b", 12 * GB);
    expect(verdict.ok).toBe(false);
    expect(verdict.ok === false && verdict.message).toMatch(/12 GB is free and it needs about 20 GB/);
  });

  it("memory guard: allows the 30B with 25 GB free", () => {
    expect(judgeMemory("qwen3:30b-a3b", 25 * GB).ok).toBe(true);
  });

  it("memory guard: counts free, inactive and speculative pages from vm_stat", () => {
    const out = [
      "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
      "Pages free:                               1000.",
      "Pages active:                             5000.",
      "Pages inactive:                           2000.",
      "Pages speculative:                         500.",
    ].join("\n");
    expect(parseVmStat(out)).toBe(3500 * 16384);
  });

  it("memory guard: a question is answered with the reason, and Qwen is not called, when memory is short", async () => {
    const t = testBrain({
      ollama: [{ content: "should not run" }],
      memoryCheck: async (model) => judgeMemory(model, 3 * GB),
    });
    const { finished } = await t.chat("what is on my calendar");
    expect(finished).toMatchObject({ stopReason: "error" });
    expect(finished?.type === "turn.finished" && finished.answer).toMatch(/not enough free memory/);
    expect(t.ollama.requests).toHaveLength(0);
  });

  it("memory guard: is skipped when the model is already loaded", async () => {
    const t = testBrain({
      ollama: [{ content: "Hello." }],
      memoryCheck: async (model) => judgeMemory(model, 3 * GB),
    });
    t.ollama.loaded.push("qwen3:8b");
    const { finished } = await t.chat("hi");
    expect(finished).toMatchObject({ stopReason: "answered", answer: "Hello." });
  });
});

describe("offload now", () => {
  it("offload command: matches offload now and free up memory, not a sentence that only mentions them", () => {
    for (const yes of ["offload now", "Offload now.", "free up memory", "Free up the memory!", "unload the model", "please offload"]) {
      expect(isOffloadCommand(yes), yes).toBe(true);
    }
    for (const no of ["how do I offload now the dishwasher", "what does free up memory mean", "offload now and then send an email", ""]) {
      expect(isOffloadCommand(no), no).toBe(false);
    }
  });

  it("offload command: unloads the loaded model at once and runs no model", async () => {
    const t = testBrain({ ollama: [] });
    t.ollama.loaded.push("qwen3:8b");
    const { finished } = await t.chat("offload now");
    expect(t.ollama.unloaded).toEqual(["qwen3:8b"]);
    expect(t.ollama.requests).toHaveLength(0);
    expect(finished?.type === "turn.finished" && finished.answer).toMatch(/out of memory/);
  });

  it("offload command: says so when nothing is loaded and does not call unload", async () => {
    const t = testBrain({ ollama: [] });
    const { finished } = await t.chat("free up memory");
    expect(t.ollama.unloaded).toEqual([]);
    expect(finished?.type === "turn.finished" && finished.answer).toMatch(/not in memory/);
  });

  it("ollama client: unload sends keep_alive 0 to /api/generate and loadedModels reads /api/ps", async () => {
    const sent: unknown[] = [];
    const client = createOllamaClient({
      host: "http://ollama.test",
      fetch: ollamaHttp((path, body) => {
        sent.push([path, body]);
        return { chunks: [path === "/api/ps" ? JSON.stringify({ models: [{ name: "qwen3:8b" }] }) : "{}"] };
      }),
    });
    await client.unload("qwen3:8b");
    expect(await client.loadedModels()).toEqual(["qwen3:8b"]);
    expect(sent[0]).toEqual(["/api/generate", { model: "qwen3:8b", keep_alive: 0 }]);
  });
});
