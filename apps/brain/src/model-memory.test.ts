import { describe, expect, it } from "vitest";
import { createOllamaClient, factsFromModelInfo } from "./ollama.js";
import {
  availableMemory,
  createMemoryProbe,
  isOffloadCommand,
  judgeMemory,
  keepAliveValue,
  kvCacheBytes,
  kvTypeFromEnvironment,
  modelMemoryGb,
  needFromName,
  needFromOllama,
  needFromOverride,
  parseKeepAlive,
  parseVmStat,
  shouldWarmUp,
  WORKING_BYTES,
  GPU_SOURCES,
  KV_SOURCES,
  type ModelFacts,
} from "./model-memory.js";
import { memoryInputs, ollamaHttp, testBrain } from "./testing/fakes.js";
import { VM_STAT_9_DEC } from "./testing/vm-stat-9-dec.js";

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
  /** qwen3:30b-a3b as Ollama lists it: file size from /api/tags, attention sizes from /api/show. */
  const QWEN_30B: ModelFacts = { weightsBytes: 18_556_699_314, layers: 48, kvHeads: 4, keyLength: 128, valueLength: 128 };
  const METAL_36GB = 30_150_672_384;
  const pages = (n: number) => n * 16384;

  it("memory guard: lets the 30B load with 16.6 GB free and 15 GB of cached files, as on 9 Dec when it refused", () => {
    const verdict = judgeMemory("qwen3:30b-a3b", {
      need: needFromOllama(QWEN_30B, 16384, { type: "q8_0", source: KV_SOURCES.running }),
      available: availableMemory(parseVmStat(VM_STAT_9_DEC)),
      gpu: { bytes: METAL_36GB, source: GPU_SOURCES.metal },
    });
    expect(verdict).toMatchObject({ ok: true, tighter: "memory" });
  });

  it("memory guard: still loads the 30B when memory is 0.2 GB short, as at 16:51 on 9 Dec when it refused; macOS makes room", () => {
    const verdict = judgeMemory("qwen3:30b-a3b", memoryInputs({ availableGb: 18.4, needGb: 18.6, gpuGb: 28.1 }));
    expect(verdict).toMatchObject({ ok: true, tighter: "memory" });
    expect(verdict).toMatchObject({ shortBytes: expect.closeTo(0.2 * GB, 0) });
    expect(verdict.summary).toMatch(/; tighter: memory; short 0.2 GB$/);
  });

  it("memory guard: a question is still sent to Qwen when memory is short, since macOS frees the rest when it loads", async () => {
    const t = testBrain({
      ollama: [{ content: "Hello." }],
      memoryCheck: async (model) => judgeMemory(model, memoryInputs({ availableGb: 18.2, needGb: 18.6, gpuGb: 28.1 })),
    });
    const { finished } = await t.chat("what model are you");
    expect(finished).toMatchObject({ stopReason: "answered", answer: "Hello." });
    expect(t.ollama.requests).toHaveLength(1);
  });

  it("available memory: counts free pages, cached files and a quarter of app memory, from vm_stat", () => {
    const a = availableMemory(parseVmStat(VM_STAT_9_DEC));
    expect(a.free).toBe(pages(126931));
    expect(a.cachedFiles).toBe(pages(947637 + 35403));
    expect(a.compressible).toBe(pages(1104559 - 35403) * 0.25);
    expect(a.bytes).toBe(a.free + a.cachedFiles + a.compressible);
  });

  it("available memory: does not add inactive and speculative pages on top of cached files, which would count them twice", () => {
    const a = availableMemory(parseVmStat(VM_STAT_9_DEC));
    const doubleCounted = pages(126931 + 820445 + 141081) + a.cachedFiles;
    expect(a.bytes).toBeLessThan(doubleCounted);
    expect(a.bytes / GB).toBeCloseTo(21.0, 1);
  });

  it("memory guard: vm_stat output with a missing line is an error, not zero pages", () => {
    const out = "Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: 1000.\nPages inactive: 2000.";
    expect(() => parseVmStat(out)).toThrow(/File-backed/);
    expect(() => parseVmStat("Pages free: 1.")).toThrow(/page size/);
  });

  it("model need: the 30B's KV cache at 16384 tokens and q8_0 is 816 MiB, as Ollama measured on 9 Dec", () => {
    expect(kvCacheBytes(QWEN_30B, 16384, "q8_0")).toBe(816 * 1024 ** 2);
    expect(kvCacheBytes(QWEN_30B, 16384, "f16")).toBe(1536 * 1024 ** 2);
  });

  it("model need: from Ollama is weights, KV cache and working memory, and says where each number came from", () => {
    const need = needFromOllama(QWEN_30B, 16384, { type: "q8_0", source: KV_SOURCES.running });
    expect(need.bytes).toBe(QWEN_30B.weightsBytes + 816 * 1024 ** 2 + WORKING_BYTES);
    expect(need.source).toBe(
      "weights 17.3 + KV 0.8 for 16384 tokens at q8_0 (running Ollama) + working 0.5, from Ollama",
    );
  });

  it("model need: the name-based guess still sizes the 30B at 20 GB and the 8B at 7 GB", () => {
    expect(modelMemoryGb("qwen3:30b-a3b")).toBe(20);
    expect(modelMemoryGb("qwen3:8b")).toBe(7);
    expect(needFromName("qwen3:30b-a3b", "Ollama gave no size")).toEqual({ bytes: 20 * GB, source: "guessed from the name, Ollama gave no size" });
  });

  it("memory guard: never refuses for memory, even 6.6 GB short, and says how short it is", () => {
    const verdict = judgeMemory("qwen3:30b-a3b", memoryInputs({ availableGb: 12, needGb: 18.6, gpuGb: 28.1 }));
    expect(verdict).toMatchObject({ ok: true, tighter: "memory" });
    expect(verdict.summary).toMatch(/^available 12.0 GB .*needs 18.6 GB .*; tighter: memory; short 6.6 GB$/);
  });

  it("memory guard: says nothing about being short when the model fits", () => {
    const verdict = judgeMemory("qwen3:30b-a3b", memoryInputs({ availableGb: 26, needGb: 18.6, gpuGb: 28.1 }));
    expect(verdict).toMatchObject({ ok: true, shortBytes: 0 });
    expect(verdict.summary).not.toMatch(/short/);
  });

  it("memory guard: refuses on the GPU limit, even with memory to spare, and says closing apps will not help", () => {
    const verdict = judgeMemory("big", memoryInputs({ availableGb: 40, needGb: 30, gpuGb: 28.1 }));
    expect(verdict).toMatchObject({ ok: false, tighter: "gpu" });
    expect(verdict.ok === false && verdict.message).toMatch(/more than the 28.1 GB the GPU may use. Closing apps will not help/);
    expect(verdict.summary).toMatch(/tighter: GPU$/);
  });

  it("memory guard: the summary shows available, needed and the GPU limit with where each came from", () => {
    const verdict = judgeMemory("qwen3:30b-a3b", {
      need: needFromOverride(14),
      available: availableMemory(parseVmStat(VM_STAT_9_DEC)),
      gpu: { bytes: METAL_36GB, source: GPU_SOURCES.metal },
    });
    expect(verdict.summary).toBe(
      "available 21.0 GB (vm_stat: free 1.9 + cached files 15.0 + quarter of app memory 4.1); " +
        "needs 14.0 GB (QWEN_MIN_FREE_GB); GPU limit 28.1 GB (Metal default); tighter: memory",
    );
  });

  it("memory guard: the summary fits a doctor line (300 characters) with the longest sources and numbers", () => {
    const huge: ModelFacts = { weightsBytes: 999 * GB, layers: 999, kvHeads: 999, keyLength: 999, valueLength: 999 };
    const available = { bytes: 999.9 * GB, free: 999.9 * GB, cachedFiles: 999.9 * GB, compressible: 999.9 * GB };
    const needs = [
      needFromOllama(huge, 1_048_576, { type: "q8_0", source: KV_SOURCES.brainEnv }),
      needFromOllama(huge, 1_048_576, { type: "f16", source: KV_SOURCES.assumed }),
      needFromName("hf.co/some-org/a-very-long-model-name-that-goes-on:Q4_K_M", "Ollama did not give the model's size"),
      needFromOverride(999.9),
    ];
    for (const need of needs) {
      for (const gpu of [{ bytes: 999.9 * GB, source: GPU_SOURCES.metal }, { bytes: 1 * GB, source: GPU_SOURCES.sysctl }, undefined]) {
        for (const avail of [available, { bytes: 0.1 * GB, free: 0.1 * GB, cachedFiles: 0, compressible: 0 }, undefined]) {
          const { summary } = judgeMemory("m", { need, available: avail, gpu });
          expect(summary.length, summary).toBeLessThanOrEqual(300);
        }
      }
    }
  });

  it("memory guard: judges on the GPU limit alone when vm_stat cannot be read", () => {
    expect(judgeMemory("m", memoryInputs({ needGb: 30, gpuGb: 28 })).ok).toBe(false);
    expect(judgeMemory("m", memoryInputs({ needGb: 10, gpuGb: 28 })).ok).toBe(true);
  });

  it("memory guard: lets the load go ahead when neither memory nor the GPU limit can be read", async () => {
    const t = testBrain({ ollama: [{ content: "Hello." }], memoryCheck: async (model) => judgeMemory(model, memoryInputs({})) });
    const { finished } = await t.chat("hi");
    expect(finished).toMatchObject({ stopReason: "answered" });
  });

  it("memory guard: a question goes through when the model is not loaded and memory is enough", async () => {
    const t = testBrain({ ollama: [{ content: "Hello." }], memoryCheck: async (model) => judgeMemory(model, memoryInputs({ availableGb: 30, gpuGb: 28 })) });
    const { finished } = await t.chat("hi");
    expect(finished).toMatchObject({ stopReason: "answered", answer: "Hello." });
  });

  it("memory guard: a question is answered with the reason, and Qwen is not called, when the model is over the GPU limit", async () => {
    const t = testBrain({
      ollama: [{ content: "should not run" }],
      memoryCheck: async (model) => judgeMemory(model, memoryInputs({ availableGb: 40, needGb: 30, gpuGb: 28 })),
    });
    const { finished } = await t.chat("what is on my calendar");
    expect(finished).toMatchObject({ stopReason: "error" });
    expect(finished?.type === "turn.finished" && finished.answer).toMatch(/more than the 28.0 GB the GPU may use/);
    expect(t.ollama.requests).toHaveLength(0);
  });

  it("memory guard: is skipped when the model is already loaded", async () => {
    const t = testBrain({
      ollama: [{ content: "Hello." }],
      memoryCheck: async (model) => judgeMemory(model, memoryInputs({ availableGb: 3, gpuGb: 28 })),
    });
    t.ollama.loaded.push("qwen3:8b");
    const { finished } = await t.chat("hi");
    expect(finished).toMatchObject({ stopReason: "answered", answer: "Hello." });
  });
});

describe("memory probe", () => {
  const QWEN_30B: ModelFacts = { weightsBytes: 18_556_699_314, layers: 48, kvHeads: 4, keyLength: 128, valueLength: 128 };

  /** A Mac as on 9 Dec: vm_stat, iogpu.wired_limit_mb 0, Metal's default from Swift, Ollama on 11434 with q8_0. */
  function mac(overrides: Record<string, string | Error> = {}) {
    const calls: string[] = [];
    const answers: Record<string, string | Error> = {
      "/usr/bin/vm_stat": VM_STAT_9_DEC,
      "/usr/sbin/sysctl": "0\n",
      "/usr/bin/swift": "30150672384\n",
      "/usr/sbin/lsof": "721\n",
      "/bin/ps": "/opt/homebrew/opt/ollama/bin/ollama serve OLLAMA_FLASH_ATTENTION=1 OLLAMA_KV_CACHE_TYPE=q8_0 HOME=/Users/x\n",
      ...overrides,
    };
    const run = async (bin: string, args: string[]) => {
      calls.push([bin, ...args].join(" "));
      const answer = answers[bin];
      if (answer === undefined || answer instanceof Error) throw answer ?? new Error(`no ${bin}`);
      return answer;
    };
    return { run, calls };
  }

  const probe = (m: ReturnType<typeof mac>, extra: Partial<Parameters<typeof createMemoryProbe>[0]> = {}) =>
    createMemoryProbe({
      numCtx: 16384,
      ollamaHost: "http://127.0.0.1:11434",
      ollama: { modelFacts: async () => QWEN_30B },
      env: () => undefined,
      run: m.run,
      platform: "darwin",
      ...extra,
    });

  it("memory probe: reads the size from Ollama, the KV cache type from the running Ollama, vm_stat and Metal's default", async () => {
    const m = mac();
    const inputs = await probe(m).inputs("qwen3:30b-a3b");
    expect(inputs.need.source).toBe("weights 17.3 + KV 0.8 for 16384 tokens at q8_0 (running Ollama) + working 0.5, from Ollama");
    expect(inputs.available?.bytes).toBe(availableMemory(parseVmStat(VM_STAT_9_DEC)).bytes);
    expect(inputs.gpu).toEqual({ bytes: 30_150_672_384, source: "Metal default" });
    expect(m.calls).toContain("/usr/sbin/lsof -nP -iTCP:11434 -sTCP:LISTEN -t");
    expect(m.calls).toContain("/bin/ps eww -o command= -p 721");
  });

  it("memory probe: falls back to the name-based guess only when Ollama does not answer", async () => {
    const down = await probe(mac(), { ollama: { modelFacts: async () => Promise.reject(new Error("unreachable")) } }).inputs("qwen3:30b-a3b");
    expect(down.need).toEqual({ bytes: 20 * GB, source: "guessed from the name, Ollama gave no size" });
    const old = await probe(mac(), { ollama: {} }).inputs("qwen3:8b");
    expect(old.need.bytes).toBe(7 * GB);
  });

  it("memory probe: QWEN_MIN_FREE_GB replaces what the model needs, and Ollama is not asked", async () => {
    let asked = false;
    const inputs = await probe(mac(), { overrideGb: 14, ollama: { modelFacts: async () => ((asked = true), QWEN_30B) } }).inputs("qwen3:30b-a3b");
    expect(inputs.need).toEqual({ bytes: 14 * GB, source: "QWEN_MIN_FREE_GB" });
    expect(asked).toBe(false);
  });

  it("memory probe: a raised iogpu.wired_limit_mb is the GPU limit, and Swift is not run", async () => {
    const m = mac({ "/usr/sbin/sysctl": "30720\n" });
    const inputs = await probe(m).inputs("qwen3:30b-a3b");
    expect(inputs.gpu).toEqual({ bytes: 30720 * 1024 ** 2, source: "iogpu.wired_limit_mb" });
    expect(m.calls.some((c) => c.startsWith("/usr/bin/swift"))).toBe(false);
  });

  it("memory probe: reads Metal's default once per process, since Swift takes about a second", async () => {
    const m = mac();
    const p = probe(m);
    await p.inputs("qwen3:30b-a3b");
    await p.inputs("qwen3:30b-a3b");
    expect(m.calls.filter((c) => c.startsWith("/usr/bin/swift"))).toHaveLength(1);
  });

  it("memory probe: OLLAMA_KV_CACHE_TYPE in the brain's environment wins over the running Ollama's", async () => {
    const inputs = await probe(mac(), { env: (n) => (n === "OLLAMA_KV_CACHE_TYPE" ? "q4_0" : undefined) }).inputs("qwen3:30b-a3b");
    expect(inputs.need.source).toMatch(/at q4_0 \(OLLAMA_KV_CACHE_TYPE\)/);
  });

  it("memory probe: assumes the largest KV cache (f16) when Ollama's setting cannot be read", async () => {
    const inputs = await probe(mac({ "/usr/sbin/lsof": new Error("lsof failed") })).inputs("qwen3:30b-a3b");
    expect(inputs.need.source).toMatch(/KV 1.5 for 16384 tokens at f16 \(assumed\)/);
    const unset = await probe(mac({ "/bin/ps": "ollama serve HOME=/Users/x" })).inputs("qwen3:30b-a3b");
    expect(unset.need.source).toMatch(/at f16 \(Ollama default\)/);
  });

  it("memory probe: leaves memory and the GPU limit unread when vm_stat and Swift fail", async () => {
    const inputs = await probe(mac({ "/usr/bin/vm_stat": new Error("x"), "/usr/bin/swift": new Error("no swift") })).inputs("qwen3:30b-a3b");
    expect(inputs.available).toBeUndefined();
    expect(inputs.gpu).toBeUndefined();
  });

  it("memory probe: reads nothing off a Mac", async () => {
    const m = mac();
    const inputs = await probe(m, { platform: "linux" }).inputs("qwen3:30b-a3b");
    expect(inputs.available).toBeUndefined();
    expect(inputs.gpu).toBeUndefined();
  });

  it("memory probe: reads the KV cache type only from an OLLAMA_KV_CACHE_TYPE word with a known value", () => {
    expect(kvTypeFromEnvironment("ollama serve OLLAMA_KV_CACHE_TYPE=q8_0 X=1")).toBe("q8_0");
    expect(kvTypeFromEnvironment("ollama serve MY_OLLAMA_KV_CACHE_TYPE=q4_0")).toBeUndefined();
    expect(kvTypeFromEnvironment("ollama serve OLLAMA_KV_CACHE_TYPE=bf16")).toBeUndefined();
  });
});

describe("ollama model facts", () => {
  const INFO = {
    "general.architecture": "qwen3moe",
    "qwen3moe.block_count": 48,
    "qwen3moe.attention.head_count": 32,
    "qwen3moe.attention.head_count_kv": 4,
    "qwen3moe.attention.key_length": 128,
    "qwen3moe.attention.value_length": 128,
    "qwen3moe.embedding_length": 2048,
  };

  it("ollama client: modelFacts takes the size from /api/tags and the attention sizes from /api/show", async () => {
    const sent: unknown[] = [];
    const client = createOllamaClient({
      host: "http://ollama.test",
      fetch: ollamaHttp((path, body) => {
        sent.push([path, body]);
        if (path === "/api/tags") return { chunks: [JSON.stringify({ models: [{ name: "qwen3:30b-a3b", size: 18_556_699_314 }, { name: "qwen3:8b", size: 5 }] })] };
        return { chunks: [JSON.stringify({ model_info: INFO })] };
      }),
    });
    expect(await client.modelFacts?.("qwen3:30b-a3b")).toEqual({ weightsBytes: 18_556_699_314, layers: 48, kvHeads: 4, keyLength: 128, valueLength: 128 });
    expect(sent[1]).toEqual(["/api/show", { model: "qwen3:30b-a3b" }]);
  });

  it("ollama client: modelFacts is undefined for a model that is not pulled, without asking /api/show", async () => {
    const paths: string[] = [];
    const client = createOllamaClient({
      host: "http://ollama.test",
      fetch: ollamaHttp((path) => (paths.push(path), { chunks: [JSON.stringify({ models: [{ name: "qwen3:8b", size: 5 }] })] })),
    });
    expect(await client.modelFacts?.("qwen3:30b-a3b")).toBeUndefined();
    expect(paths).toEqual(["/api/tags"]);
  });

  it("model facts: key and value lengths fall back to embedding length over heads, and per-layer KV heads use the largest", () => {
    const info = { "general.architecture": "x", "x.block_count": 2, "x.attention.head_count": 8, "x.attention.head_count_kv": [2, 4], "x.embedding_length": 1024 };
    expect(factsFromModelInfo(info, 10)).toEqual({ weightsBytes: 10, layers: 2, kvHeads: 4, keyLength: 128, valueLength: 128 });
  });

  it("model facts: undefined when the architecture or the layer count is missing", () => {
    expect(factsFromModelInfo({ ...INFO, "general.architecture": undefined }, 10)).toBeUndefined();
    expect(factsFromModelInfo({ ...INFO, "qwen3moe.block_count": undefined }, 10)).toBeUndefined();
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

  it("offload command: understands the ordinary ways I say it, by voice or typed", () => {
    for (const yes of ["Can you offload?", "offload it", "Offload now, thanks.", "Hey bro, offload.", "unload the model now please", "offload yourself", "could you free up some RAM?", "offload the model from memory", "Just offload, bro."]) {
      expect(isOffloadCommand(yes), yes).toBe(true);
    }
    for (const no of ["can you tell me how to offload a truck?", "offload it and then check my mail", "why did you offload?", "offloading takes how long"]) {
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

  it("offload command: unloads both the fast and the thinking model when both are in memory", async () => {
    const t = testBrain({ ollama: [], qwenModel: INSTRUCT, qwenThinkingModel: THINKING });
    t.ollama.loaded.push(INSTRUCT, THINKING);
    const { finished } = await t.chat("offload now");
    expect(t.ollama.unloaded).toEqual([INSTRUCT, THINKING]);
    expect(finished?.type === "turn.finished" && finished.answer).toMatch(/are out of memory/);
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

const INSTRUCT = "qwen3:30b-a3b-instruct-2507-q4_K_M";
const THINKING = "qwen3:30b-a3b";

describe("thinking model swap", () => {
  it("thinking swap: a date-math question unloads the instruct model, is answered by the thinking model with think on, then the instruct model is read back in", async () => {
    const t = testBrain({ ollama: [{ content: "23 days." }, { content: "" }], qwenModel: INSTRUCT, qwenThinkingModel: THINKING });
    t.ollama.loaded.push(INSTRUCT);
    const { finished } = await t.chat("how many days until new year?");
    await t.brain.swapBack;
    expect(finished?.type === "turn.finished" && finished.answer).toBe("23 days.");
    expect(t.ollama.requests[0]).toMatchObject({ model: THINKING, think: true });
    expect(t.ollama.unloaded).toEqual([INSTRUCT, THINKING]);
    // The warm-up: one token on the instruct model, so the next ordinary question does not wait for a load.
    expect(t.ollama.requests[1]).toMatchObject({ model: INSTRUCT, think: false, maxTokens: 1 });
  });

  it("thinking swap: an ordinary question stays on the instruct model, with think off, no /no_think and no unload", async () => {
    const t = testBrain({ ollama: [{ content: "Nothing on Thursday." }], qwenModel: INSTRUCT, qwenThinkingModel: THINKING });
    t.ollama.loaded.push(INSTRUCT);
    await t.chat("what's on Thursday? and did Kemal write?");
    await t.brain.swapBack;
    expect(t.ollama.requests).toHaveLength(1);
    expect(t.ollama.requests[0]).toMatchObject({ model: INSTRUCT, think: false });
    expect(t.ollama.requests[0]?.messages.at(-1)?.content).not.toMatch(/\/no_think/);
    expect(t.ollama.unloaded).toEqual([]);
  });

  it("thinking swap: think:false from the caller (the morning summary) keeps a reasoning question on the instruct model", async () => {
    const t = testBrain({ ollama: [{ content: "Summary." }], qwenModel: INSTRUCT, qwenThinkingModel: THINKING });
    await t.chat("how many days until new year?", { think: false });
    expect(t.ollama.requests.map((r) => r.model)).toEqual([INSTRUCT]);
  });

  it("thinking swap: think:true from the caller sends any question to the thinking model", async () => {
    const t = testBrain({ ollama: [{ content: "Good." }, { content: "" }], qwenModel: INSTRUCT, qwenThinkingModel: THINKING });
    await t.chat("hi", { think: true });
    await t.brain.swapBack;
    expect(t.ollama.requests[0]).toMatchObject({ model: THINKING, think: true });
  });

  it("thinking swap: with no thinking model set, a reasoning question stays on the instruct model", async () => {
    const t = testBrain({ ollama: [{ content: "23 days." }], qwenModel: INSTRUCT });
    await t.chat("how many days until new year?");
    expect(t.ollama.requests.map((r) => r.model)).toEqual([INSTRUCT]);
  });

  it("thinking swap: the 8B backup thinks on its own and never swaps to the thinking model", async () => {
    const t = testBrain({ ollama: [{ content: "23 days." }], qwenModel: "qwen3:8b", qwenThinkingModel: THINKING });
    await t.chat("how many days until new year?");
    expect(t.ollama.requests.map((r) => r.model)).toEqual(["qwen3:8b"]);
  });

  it("thinking swap: the memory check runs for the thinking model once the instruct model has left", async () => {
    const checked: string[] = [];
    const t = testBrain({
      ollama: [{ content: "23 days." }, { content: "" }],
      qwenModel: INSTRUCT,
      qwenThinkingModel: THINKING,
      memoryCheck: async (model) => {
        checked.push(model);
        return { ok: true, summary: "fits", tighter: undefined, shortBytes: 0 };
      },
    });
    t.ollama.loaded.push(INSTRUCT);
    await t.chat("how many days until new year?");
    await t.brain.swapBack;
    expect(checked).toEqual([THINKING]);
    expect(t.ollama.unloaded[0]).toBe(INSTRUCT);
  });

  it("thinking swap: when the thinking turn fails, the instruct model is still read back in", async () => {
    const t = testBrain({ ollama: [], qwenModel: INSTRUCT, qwenThinkingModel: THINKING });
    const { finished } = await t.chat("how many days until new year?");
    await t.brain.swapBack;
    expect(finished?.type === "turn.finished" && finished.stopReason).toBe("error");
    expect(t.ollama.unloaded).toEqual([THINKING]);
    expect(t.ollama.requests.map((r) => r.model)).toEqual([THINKING, INSTRUCT]);
  });

  it("thinking swap: a second reasoning question while the thinking model lingers reuses it, with no second swap", async () => {
    const t = testBrain({ ollama: [{ content: "23 days." }, { content: "Friday." }], qwenModel: INSTRUCT, qwenThinkingModel: THINKING, thinkingLingerMs: 60_000 });
    t.ollama.loaded.push(INSTRUCT);
    await t.chat("how many days until new year?");
    await t.chat("what day of the week is new year's eve?");
    expect(t.ollama.requests.map((r) => r.model)).toEqual([THINKING, THINKING]);
    expect(t.ollama.unloaded).toEqual([INSTRUCT]);
  });

  it("thinking swap: an ordinary question while the thinking model lingers swaps back at once and is answered by the instruct model", async () => {
    const t = testBrain({ ollama: [{ content: "23 days." }, { content: "Nothing." }], qwenModel: INSTRUCT, qwenThinkingModel: THINKING, thinkingLingerMs: 60_000 });
    t.ollama.loaded.push(INSTRUCT);
    await t.chat("how many days until new year?");
    const { finished } = await t.chat("what's on Thursday?");
    expect(finished?.type === "turn.finished" && finished.answer).toBe("Nothing.");
    expect(t.ollama.requests.map((r) => r.model)).toEqual([THINKING, INSTRUCT]);
    expect(t.ollama.unloaded).toEqual([INSTRUCT, THINKING]);
    expect(t.ollama.mostLoaded()).toBe(1);
  });

  it("thinking swap: with nothing asked, the instruct model is read back in once the linger time is up", async () => {
    const t = testBrain({ ollama: [{ content: "23 days." }, { content: "" }], qwenModel: INSTRUCT, qwenThinkingModel: THINKING, thinkingLingerMs: 20 });
    t.ollama.loaded.push(INSTRUCT);
    await t.chat("how many days until new year?");
    expect(t.ollama.unloaded).toEqual([INSTRUCT]);
    await new Promise((resolve) => setTimeout(resolve, 60));
    await t.brain.swapBack;
    expect(t.ollama.unloaded).toEqual([INSTRUCT, THINKING]);
    expect(t.ollama.requests[1]).toMatchObject({ model: INSTRUCT, maxTokens: 1 });
  });

  it("thinking swap: an ordinary question asked during a thinking answer waits for it, so the thinking model is never cut off and both never load together", async () => {
    let finishThinking!: () => void;
    const thinkingHeld = new Promise<void>((resolve) => (finishThinking = resolve));
    const t = testBrain({
      ollama: [{ content: "23 days.", wait: thinkingHeld }, { content: "Nothing." }],
      qwenModel: INSTRUCT,
      qwenThinkingModel: THINKING,
      thinkingLingerMs: 60_000,
    });
    t.ollama.loaded.push(INSTRUCT);
    const slow = t.chat("how many days until new year?");
    await new Promise((resolve) => setTimeout(resolve, 20));
    const quick = t.chat("what's on Thursday?");
    await new Promise((resolve) => setTimeout(resolve, 20));
    // The ordinary question has not reached Ollama while the thinking answer runs, and nothing was unloaded under it.
    expect(t.ollama.requests.map((r) => r.model)).toEqual([THINKING]);
    expect(t.ollama.unloaded).toEqual([INSTRUCT]);
    finishThinking();
    const [first, second] = await Promise.all([slow, quick]);
    expect(first.finished?.type === "turn.finished" && first.finished.answer).toBe("23 days.");
    expect(second.finished?.type === "turn.finished" && second.finished.answer).toBe("Nothing.");
    expect(t.ollama.requests.map((r) => r.model)).toEqual([THINKING, INSTRUCT]);
    expect(t.ollama.mostLoaded()).toBe(1);
  });

  it("thinking swap: a thinking model refused by the memory check brings the instruct model back at once, without lingering", async () => {
    const t = testBrain({
      ollama: [{ content: "" }],
      qwenModel: INSTRUCT,
      qwenThinkingModel: THINKING,
      thinkingLingerMs: 60_000,
      memoryCheck: async () => ({ ok: false, summary: "over", tighter: "gpu", message: "Too big for the GPU." }),
    });
    t.ollama.loaded.push(INSTRUCT);
    const { finished } = await t.chat("how many days until new year?");
    await t.brain.swapBack;
    expect(finished?.type === "turn.finished" && finished.answer).toBe("Too big for the GPU.");
    expect(t.ollama.requests).toEqual([expect.objectContaining({ model: INSTRUCT, maxTokens: 1 })]);
  });
});
