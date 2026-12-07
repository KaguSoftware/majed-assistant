import { describe, expect, it } from "vitest";
import { createOllamaClient } from "./ollama.js";
import { isOffloadCommand, judgeMemory, keepAliveValue, modelMemoryGb, parseKeepAlive, parseVmStat, shouldWarmUp } from "./model-memory.js";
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

describe("keep-alive on the wire", () => {
  it("keep-alive: unit-less values go to Ollama as JSON numbers, because it rejects the string \"120\" with a 400", () => {
    expect(keepAliveValue("120")).toBe(120);
    expect(keepAliveValue("-1")).toBe(-1);
    expect(keepAliveValue("5m")).toBe("5m");
  });

  it("ollama client: a unit-less keep-alive is sent as a number in the chat request", async () => {
    const sent: any[] = [];
    const client = createOllamaClient({
      host: "http://ollama.test",
      keepAlive: "120",
      fetch: ollamaHttp((_p, body) => {
        sent.push(body);
        return { chunks: [JSON.stringify({ message: { content: "" }, done: true }) + "\n"] };
      }),
    });
    await client.chat({ model: "m", messages: [], think: false });
    expect(sent[0].keep_alive).toBe(120);
  });
});

describe("warm-up", () => {
  it("warm-up: is skipped for the 30B, which loads only while in use, and kept for the 8B", () => {
    expect(shouldWarmUp("qwen3:30b-a3b")).toBe(false);
    expect(shouldWarmUp("qwen3:8b")).toBe(true);
  });
});

describe("memory guard", () => {
  it("memory guard: a question goes through when the model is not loaded and memory is enough", async () => {
    const t = testBrain({ ollama: [{ content: "Hello." }], memoryCheck: async (model) => judgeMemory(model, 30 * GB) });
    const { finished } = await t.chat("hi");
    expect(finished).toMatchObject({ stopReason: "answered", answer: "Hello." });
  });

  it("memory guard: lets the load go ahead when free memory cannot be read", async () => {
    const t = testBrain({ ollama: [{ content: "Hello." }], memoryCheck: async (model) => judgeMemory(model, undefined) });
    const { finished } = await t.chat("hi");
    expect(finished).toMatchObject({ stopReason: "answered" });
  });

  it("memory guard: vm_stat output with a missing line is an error, not zero pages", () => {
    const out = "Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: 1000.\nPages inactive: 2000.";
    expect(() => parseVmStat(out)).toThrow(/speculative/);
    expect(() => parseVmStat("Pages free: 1.")).toThrow(/page size/);
  });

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
    for (const yes of ["offload now", "Offload now.", "free up memory", "Free up the memory!", "unload the model", "please offload", "offload now please", "Offload now, please.", "free up some memory", "free up some memory please"]) {
      expect(isOffloadCommand(yes), yes).toBe(true);
    }
    for (const no of ["how do I offload now the dishwasher", "what does free up memory mean", "offload now and then send an email", "free up some memory and email Parsa", ""]) {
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
