import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { DoctorCheck, ToolPackage } from "@assistant/mcp-server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig, type Config } from "./config.js";
import {
  CONTEXT_RESERVE_TOKENS,
  contextCheck,
  coreChecks,
  estimateTokens,
  formatDoctor,
  packageChecks,
  runDoctor,
  type DoctorDeps,
  type NamedResult,
} from "./doctor.js";
import { KAGUOS_REFRESH_TOKEN } from "./host.js";
import { OllamaError } from "./ollama.js";
import { fakeOllama, fixedMemory, memoryInputs } from "./testing/fakes.js";
import { VM_STAT_9_DEC } from "./testing/vm-stat-9-dec.js";
import { createMemoryProbe } from "./model-memory.js";

let dataDir: string;
beforeAll(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), "doctor-test-"));
});
afterAll(async () => {
  await rm(dataDir, { recursive: true, force: true });
});

const OWNER_ID = "11111111-1111-4111-8111-111111111111";

function config(env: Record<string, string> = {}): Config {
  return loadConfig({
    BRAIN_DATA_DIR: dataDir,
    ASSISTANT_OWNER_USER_ID: OWNER_ID,
    BRAIN_LOCAL_TOKEN: "t".repeat(32),
    ...env,
  });
}

async function check(overrides: Partial<DoctorDeps> = {}, env: Record<string, string> = {}): Promise<Record<string, NamedResult>> {
  const results = await runDoctor(
    coreChecks({
      config: config(env),
      ollama: fakeOllama([], ["qwen3:30b-a3b-instruct-2507-q4_K_M", "qwen3:30b-a3b", "qwen3:8b", "bge-m3:latest"]),
      secrets: { get: async () => undefined, set: async () => {}, delete: async () => {} },
      memory: fixedMemory(memoryInputs({ availableGb: 30, gpuGb: 28.1 })),
      run: async (_bin, args) => (args[0] === "--version" ? "2.1.328 (Claude Code)\n" : JSON.stringify({ loggedIn: true })),
      fetch: async () => new Response("{}", { status: 200 }),
      promptFromFile: true,
      nodeVersion: "24.11.1",
      ...overrides,
    }),
  );
  return Object.fromEntries(results.map((r) => [r.name, r]));
}

const SUPABASE = { KAGUOS_SUPABASE_URL: "https://kagu.supabase.test", KAGUOS_SUPABASE_ANON_KEY: "anon" };

describe("doctor", () => {
  it("doctor: everything healthy shows OK for the core dependencies", async () => {
    const r = await check();
    expect(Object.values(r).map((x) => [x.name, x.status])).toEqual([
      ["node", "ok"],
      ["brain auth", "ok"],
      ["local data", "ok"],
      ["system prompt", "ok"],
      ["ollama", "ok"],
      ["qwen thinking model", "ok"],
      ["qwen memory", "ok"],
      ["qwen keep-alive", "ok"],
      ["claude code", "ok"],
      ["supabase", "skip"],
      ["kagu os session", "skip"],
    ]);
    expect(r["ollama"]?.detail).toBe("running, qwen3:30b-a3b-instruct-2507-q4_K_M is pulled");
    expect(r["qwen thinking model"]?.detail).toBe("qwen3:30b-a3b is pulled; it answers sums, date math and free-slot questions");
    expect(r["claude code"]?.detail).toBe("2.1.328 (Claude Code), signed in");
  });

  it("doctor: the ollama check fails with the pull command when the 30B is not pulled", async () => {
    const r = await check({ ollama: fakeOllama([], ["qwen3:8b"]) }, { QWEN_MODEL: "qwen3:30b-a3b" });
    expect(r["ollama"]).toMatchObject({ status: "fail", fix: "run: ollama pull qwen3:30b-a3b" });
    expect(r["qwen model"]).toBeUndefined();
  });

  it("doctor: QWEN_MODEL=qwen3:8b still works as the backup", async () => {
    const r = await check({}, { QWEN_MODEL: "qwen3:8b" });
    expect(r["ollama"]).toMatchObject({ status: "ok", detail: "running, qwen3:8b is pulled" });
  });

  it("doctor: qwen memory check only warns for the 30B when 10 GB is available and it is not loaded", async () => {
    const memory = fixedMemory(memoryInputs({ availableGb: 10, needGb: 18.6, gpuGb: 28.1 }));
    const r = await check({ memory, ollama: fakeOllama([], ["qwen3:30b-a3b"]) }, { QWEN_MODEL: "qwen3:30b-a3b" });
    expect(r["qwen memory"]).toMatchObject({ status: "skip", fix: "it still loads; the first answer may be slower while macOS frees memory" });
    expect(r["qwen memory"]?.detail).toMatch(/^available 10.0 GB .*; needs 18.6 GB \(test\); GPU limit 28.1 GB \(test\); tighter: memory; short 8.6 GB$/);
  });

  it("doctor: qwen memory line with real numbers from Ollama, vm_stat and Metal fits the contract's 300 characters", async () => {
    const answers: Record<string, string> = {
      "/usr/bin/vm_stat": VM_STAT_9_DEC,
      "/usr/sbin/sysctl": "0\n",
      "/usr/bin/swift": "30150672384\n",
      "/usr/sbin/lsof": "721\n",
      "/bin/ps": "ollama serve OLLAMA_KV_CACHE_TYPE=q8_0\n",
    };
    const memory = createMemoryProbe({
      numCtx: 16384,
      ollamaHost: "http://127.0.0.1:11434",
      ollama: { modelFacts: async () => ({ weightsBytes: 18_556_699_314, layers: 48, kvHeads: 4, keyLength: 128, valueLength: 128 }) },
      env: () => undefined,
      run: async (bin) => answers[bin] ?? Promise.reject(new Error(bin)),
      platform: "darwin",
    });
    const r = await check({ memory, ollama: fakeOllama([], ["qwen3:30b-a3b"]) }, { QWEN_MODEL: "qwen3:30b-a3b" });
    expect(r["qwen memory"]?.detail).not.toBe("the check returned an invalid result");
    expect(r["qwen memory"]?.status).toBe("ok");
    expect(r["qwen memory"]?.detail).toMatch(/needs 18.6 GB .*from Ollama/);
  });

  it("doctor: qwen memory check fails when the model is bigger than the GPU limit, since closing apps cannot help", async () => {
    const memory = fixedMemory(memoryInputs({ availableGb: 40, needGb: 30, gpuGb: 28.1 }));
    const r = await check({ memory, ollama: fakeOllama([], ["qwen3:30b-a3b"]) }, { QWEN_MODEL: "qwen3:30b-a3b" });
    expect(r["qwen memory"]).toMatchObject({ status: "fail", fix: "use a smaller model or a lower QWEN_NUM_CTX in .env.local" });
    expect(r["qwen memory"]?.detail).toMatch(/tighter: GPU$/);
  });

  it("doctor: qwen memory check shows available, needed and the GPU limit when it passes", async () => {
    const r = await check({}, { QWEN_MODEL: "qwen3:30b-a3b" });
    expect(r["qwen memory"]).toMatchObject({ status: "ok" });
    expect(r["qwen memory"]?.detail).toMatch(/^available 30.0 GB \(vm_stat: free 30.0 .*\); needs 18.6 GB \(test\); GPU limit 28.1 GB \(test\); tighter: GPU$/);
  });

  it("doctor: qwen memory check is OK while the 30B is loaded, even with 10 GB free", async () => {
    const ollama = fakeOllama([], ["qwen3:30b-a3b"]);
    ollama.loaded.push("qwen3:30b-a3b");
    const r = await check({ memory: fixedMemory(memoryInputs({ availableGb: 10 })), ollama }, { QWEN_MODEL: "qwen3:30b-a3b" });
    expect(r["qwen memory"]).toMatchObject({ status: "ok", detail: "qwen3:30b-a3b is in memory now" });
  });

  it("doctor: qwen memory check skips when free memory cannot be read", async () => {
    const r = await check({ memory: fixedMemory(memoryInputs({ gpuGb: 28.1 })) });
    expect(r["qwen memory"]?.status).toBe("skip");
    expect(r["qwen memory"]?.detail).toMatch(/available memory unreadable.*loads without a memory check$/);
  });

  it("doctor: qwen keep-alive check fails when the 30B would stay loaded for 24 hours", async () => {
    const r = await check({}, { QWEN_MODEL: "qwen3:30b-a3b", QWEN_KEEP_ALIVE: "24h" });
    expect(r["qwen keep-alive"]?.status).toBe("fail");
    expect((await check({}, { QWEN_MODEL: "qwen3:30b-a3b", QWEN_KEEP_ALIVE: "5m" }))["qwen keep-alive"]).toMatchObject({ status: "ok", detail: "stays loaded 5m after the last answer" });
  });

  it("doctor: qwen keep-alive -1 (loaded until offload now) is fine for the 30B", async () => {
    expect((await check({}, { QWEN_MODEL: "qwen3:30b-a3b" }))["qwen keep-alive"]).toMatchObject({ status: "ok", detail: 'stays loaded until you say "offload now"' });
  });

  it("config: keep-alive defaults to -1 (loaded until offload now), preload is on, and a bad value is refused with its name", () => {
    expect(loadConfig({}).qwenKeepAlive).toBe("-1");
    expect(loadConfig({}).qwenPreload).toBe(true);
    expect(loadConfig({ QWEN_PRELOAD: "no" }).qwenPreload).toBe(false);
    expect(() => loadConfig({ QWEN_KEEP_ALIVE: "soon" })).toThrow(/QWEN_KEEP_ALIVE/);
  });

  it("doctor: Ollama not running is a failure with the fix", async () => {
    const down = fakeOllama([]);
    down.listModels = async () => {
      throw new OllamaError("Ollama is not reachable at http://127.0.0.1:11434. Is it running?", "unreachable");
    };
    const r = await check({ ollama: down });
    expect(r["ollama"]).toMatchObject({
      status: "fail",
      detail: "Ollama is not reachable at http://127.0.0.1:11434. Is it running?",
      fix: "install Ollama from ollama.com and start it",
    });
  });

  it("doctor: Ollama running without the Qwen model says which model to pull", async () => {
    const r = await check({ ollama: fakeOllama([], ["llama3.1:8b"]) });
    expect(r["ollama"]).toMatchObject({ status: "fail", detail: "running, but qwen3:30b-a3b-instruct-2507-q4_K_M is not pulled", fix: "run: ollama pull qwen3:30b-a3b-instruct-2507-q4_K_M" });
  });

  it("doctor: the thinking model not pulled fails with the pull command or the way to turn it off", async () => {
    const r = await check({ ollama: fakeOllama([], ["qwen3:30b-a3b-instruct-2507-q4_K_M"]) });
    expect(r["qwen thinking model"]).toMatchObject({ status: "fail", fix: "run: ollama pull qwen3:30b-a3b, or set QWEN_THINKING_MODEL=off" });
  });

  it("doctor: the thinking model line is skipped when it is off or when QWEN_MODEL thinks on its own", async () => {
    expect((await check({}, { QWEN_THINKING_MODEL: "off" }))["qwen thinking model"]).toMatchObject({ status: "skip", detail: "off: every question stays on QWEN_MODEL" });
    expect((await check({}, { QWEN_MODEL: "qwen3:8b" }))["qwen thinking model"]).toMatchObject({ status: "skip", detail: "not used: qwen3:8b can think on its own" });
  });

  it("doctor: Claude Code signed out is a failure", async () => {
    const r = await check({ run: async (_b, args) => (args[0] === "--version" ? "2.1.328\n" : JSON.stringify({ loggedIn: false })) });
    expect(r["claude code"]).toMatchObject({ status: "fail", detail: "2.1.328, not signed in", fix: "run: claude auth login" });
  });

  it("doctor: Claude Code missing is a failure", async () => {
    const r = await check({
      run: async () => {
        throw new Error("ENOENT");
      },
    });
    expect(r["claude code"]).toMatchObject({ status: "fail", detail: '"claude" did not run' });
  });

  it("doctor: an old Node version is a failure", async () => {
    expect((await check({ nodeVersion: "22.12.0" }))["node"]?.status).toBe("fail");
    expect((await check({ nodeVersion: "22.13.0" }))["node"]?.status).toBe("ok");
  });

  it("doctor: a missing system prompt is a note, not a failure", async () => {
    expect((await check({ promptFromFile: false }))["system prompt"]).toMatchObject({ status: "skip" });
  });

  it("doctor: a data folder that cannot be written is a failure", async () => {
    const r = await check({}, { BRAIN_DATA_DIR: "/dev/null/nope" });
    expect(r["local data"]?.status).toBe("fail");
  });

  it("doctor: with Supabase configured it checks reachability and the saved session", async () => {
    const signedOut = await check({}, SUPABASE);
    expect(signedOut["supabase"]).toMatchObject({ status: "ok", detail: "reachable" });
    expect(signedOut["kagu os session"]).toMatchObject({ status: "fail", detail: "no session in the Keychain" });

    const signedIn = await check(
      { secrets: { get: async (n) => (n === KAGUOS_REFRESH_TOKEN ? "r" : undefined), set: async () => {}, delete: async () => {} } },
      SUPABASE,
    );
    expect(signedIn["kagu os session"]?.status).toBe("ok");
  });

  it("doctor: Supabase unreachable is a failure", async () => {
    const r = await check(
      {
        fetch: async () => {
          throw new TypeError("fetch failed");
        },
      },
      SUPABASE,
    );
    expect(r["supabase"]).toMatchObject({ status: "fail", detail: "not reachable" });
  });

  it("doctor: includes each tool package's own checks, prefixed with the package name", async () => {
    const whatsappOpen: DoctorCheck = { name: "desktop app", run: async () => ({ status: "fail", detail: "WhatsApp desktop is closed", fix: "open WhatsApp" }) };
    const packages: ToolPackage[] = [
      { name: "whatsapp", tools: [], doctor: [whatsappOpen] },
      { name: "calendar", tools: [] },
    ];
    expect(await runDoctor(packageChecks(packages))).toEqual([
      { name: "whatsapp: desktop app", status: "fail", detail: "WhatsApp desktop is closed", fix: "open WhatsApp" },
    ]);
  });

  it("doctor: a check that crashes or returns nonsense is a failure, not a crash", async () => {
    const results = await runDoctor([
      {
        name: "boom",
        run: async () => {
          throw new Error("kaboom");
        },
      },
      { name: "nonsense", run: async () => ({ status: "great" }) as never },
    ]);
    expect(results).toEqual([
      { name: "boom", status: "fail", detail: "the check crashed: kaboom" },
      { name: "nonsense", status: "fail", detail: "the check returned an invalid result" },
    ]);
  });

  it("doctor: prints one aligned line per dependency, with the fix for failures", () => {
    const text = formatDoctor([
      { name: "ollama", status: "ok", detail: "running, qwen3:8b is pulled" },
      { name: "claude code", status: "fail", detail: "not signed in", fix: "run: claude auth login" },
      { name: "supabase", status: "skip", detail: "not configured" },
    ]);
    expect(text).toBe(
      [
        "OK    ollama       running, qwen3:8b is pulled",
        "FAIL  claude code  not signed in  ->  run: claude auth login",
        "SKIP  supabase     not configured",
      ].join("\n"),
    );
  });
});

describe("config", () => {
  it("config: has working defaults", () => {
    const c = loadConfig({});
    expect(c).toMatchObject({
      port: 8787,
      mcpPort: 8788,
      ollamaHost: "http://127.0.0.1:11434",
      qwenModel: "qwen3:30b-a3b-instruct-2507-q4_K_M",
      qwenThinkingModel: "qwen3:30b-a3b",
      enableDummyTools: false,
      localToken: undefined,
      supabase: undefined,
      claude: { bin: "claude", builtinTools: ["WebSearch"], dailyMaxRuns: 50, dailyMaxUsd: 5 },
    });
    expect(c.dataDir.endsWith("/data")).toBe(true);
    expect(c.systemPromptPath.endsWith("/prompts/system.md")).toBe(true);
  });

  it("config: QWEN_THINKING_MODEL=off or empty turns the thinking model off", () => {
    expect(loadConfig({ QWEN_THINKING_MODEL: "off" }).qwenThinkingModel).toBeUndefined();
    expect(loadConfig({ QWEN_THINKING_MODEL: "" }).qwenThinkingModel).toBeUndefined();
    expect(loadConfig({ QWEN_THINKING_MODEL: "qwen3:30b-a3b-thinking-2507-q4_K_M" }).qwenThinkingModel).toBe("qwen3:30b-a3b-thinking-2507-q4_K_M");
  });

  it("config: empty values in .env count as not set", () => {
    expect(loadConfig({ KAGUOS_SUPABASE_URL: "", KAGUOS_SUPABASE_ANON_KEY: "", BRAIN_LOCAL_TOKEN: "" }).supabase).toBeUndefined();
  });

  it("config: a short local token is refused", () => {
    expect(() => loadConfig({ BRAIN_LOCAL_TOKEN: "short" })).toThrow(/BRAIN_LOCAL_TOKEN must be at least 32 characters/);
  });

  it("config: a bad port or owner id is refused with the variable's name", () => {
    expect(() => loadConfig({ BRAIN_PORT: "abc" })).toThrow(/BRAIN_PORT/);
    expect(() => loadConfig({ ASSISTANT_OWNER_USER_ID: "majed" })).toThrow(/ASSISTANT_OWNER_USER_ID/);
  });

  it("config: Claude's built-in tools can be turned off entirely", () => {
    expect(loadConfig({ CLAUDE_BUILTIN_TOOLS: "" }).claude.builtinTools).toEqual([]);
    expect(loadConfig({ CLAUDE_BUILTIN_TOOLS: "WebSearch, WebFetch" }).claude.builtinTools).toEqual(["WebSearch", "WebFetch"]);
  });
});

describe("doctor: qwen context", () => {
  const tools = (count: number, chars: number) => Array.from({ length: count }, (_, i) => ({ name: `tool_${i}`, description: "x".repeat(chars) }));

  it("qwen context: a prompt and tool list that fit, with room for the conversation, pass", async () => {
    const result = await contextCheck({ systemPrompt: "s".repeat(5000), tools: tools(40, 600), numCtx: 16384 }).run();
    expect(result).toMatchObject({ status: "ok" });
    expect(result.detail).toContain("40 tools");
  });

  it("qwen context: a prompt and tool list bigger than the context fail, because Ollama would cut the prompt and the model would lose tools", async () => {
    const result = await contextCheck({ systemPrompt: "s".repeat(5000), tools: tools(40, 600), numCtx: 8192 }).run();
    expect(result).toMatchObject({ status: "fail" });
    expect(result.fix).toContain("QWEN_NUM_CTX");
  });

  it("qwen context: the room kept for the conversation counts, so a prompt that only just fits still fails", async () => {
    const chars = 5000 + JSON.stringify(tools(10, 100)).length;
    const exactly = estimateTokens(chars);
    expect((await contextCheck({ systemPrompt: "s".repeat(5000), tools: tools(10, 100), numCtx: exactly + CONTEXT_RESERVE_TOKENS - 1 }).run()).status).toBe("fail");
    expect((await contextCheck({ systemPrompt: "s".repeat(5000), tools: tools(10, 100), numCtx: exactly + CONTEXT_RESERVE_TOKENS }).run()).status).toBe("ok");
  });

  it("qwen context: the default context size is big enough for the real size measured on 6 Dec 2026 (4,889 characters of prompt, 27,809 of tools)", async () => {
    const result = await contextCheck({ systemPrompt: "s".repeat(4889), tools: [{ blob: "t".repeat(27_790) }], numCtx: config().qwenNumCtx }).run();
    expect(result.status).toBe("ok");
  });
});
