/**
 * Keeping the local model's memory in check: the keep-alive setting, the
 * "offload now" command, and the memory check before a load.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";

const exec = promisify(execFile);
const GB = 1024 ** 3;

/**
 * Turns Ollama's keep_alive into seconds: "5m", "1h30m", "90s", a bare number of seconds, or a negative
 * number for "never unload". Returns undefined when it is not one of those.
 */
export function parseKeepAlive(value: string): number | undefined {
  const text = value.trim();
  if (/^-\d+(\.\d+)?[smh]?$/.test(text)) return Infinity;
  if (/^\d+(\.\d+)?$/.test(text)) return Number(text);
  if (!/^(\d+(\.\d+)?[smh])+$/.test(text)) return undefined;
  const unit = { s: 1, m: 60, h: 3600 } as const;
  let total = 0;
  for (const [, n, u] of text.matchAll(/(\d+(?:\.\d+)?)([smh])/g)) total += Number(n) * unit[u as "s" | "m" | "h"];
  return total;
}

/**
 * What goes in the request. Ollama reads a JSON string as a Go duration and answers 400 "missing unit" to "120",
 * but accepts the number 120 (checked against a running Ollama, 7 Dec 2026). So unit-less values go as numbers.
 */
export function keepAliveValue(value: string): string | number {
  return /^-?\d+(\.\d+)?$/.test(value.trim()) ? Number(value) : value.trim();
}

/** A model that is loaded only while in use is not read once at start: that would load it for nothing. */
export function shouldWarmUp(model: string): boolean {
  return modelMemoryGb(model) < 20;
}

/**
 * Memory a model needs while loaded, in GB, guessed from its name. The 30B is about 18 GB, plus its context.
 * Only for warm-up and keep-alive advice, and for the memory check when Ollama does not give the real size.
 */
export function modelMemoryGb(model: string): number {
  const size = /(\d+(?:\.\d+)?)b\b/i.exec(model);
  const params = size ? Number(size[1]) : 8;
  return params >= 20 ? 20 : params >= 12 ? 12 : 7;
}

/** Runs a system tool by its absolute path and returns its stdout. Replaced in tests. */
export type Runner = (bin: string, args: string[]) => Promise<string>;
const defaultRun: Runner = async (bin, args) => String((await exec(bin, args, { timeout: 20_000 })).stdout);

const gb = (bytes: number): string => (Math.round((bytes / GB) * 10) / 10).toFixed(1);

// ---------------------------------------------------------------- available memory

/** The vm_stat counts the check uses, in bytes. */
export interface VmStat {
  free: number;
  purgeable: number;
  /** File-backed pages: Activity Monitor's cached files, without the purgeable part. */
  fileBacked: number;
  /** Anonymous pages: app memory, with the purgeable part. */
  anonymous: number;
}

const pagesLine = (output: string, label: string): string | undefined =>
  new RegExp(`^${label}:\\s+(\\d+)`, "m").exec(output)?.[1];

const found = (what: string) => z.string({ message: `vm_stat: no ${what}` }).transform(Number);
const VmStatSchema = z.object({
  pageSize: found("page size"),
  free: found("Pages free line"),
  speculative: found("Pages speculative line"),
  purgeable: found("Pages purgeable line"),
  fileBacked: found("File-backed pages line"),
  anonymous: found("Anonymous pages line"),
});

export function parseVmStat(output: string): VmStat {
  const parsed = VmStatSchema.safeParse({
    pageSize: /page size of (\d+) bytes/.exec(output)?.[1],
    free: pagesLine(output, "Pages free"),
    speculative: pagesLine(output, "Pages speculative"),
    purgeable: pagesLine(output, "Pages purgeable"),
    fileBacked: pagesLine(output, "File-backed pages"),
    anonymous: pagesLine(output, "Anonymous pages"),
  });
  if (!parsed.success) throw new Error(parsed.error.issues.map((i) => i.message).join("; "));
  const v = parsed.data;
  return { free: v.free * v.pageSize, purgeable: v.purgeable * v.pageSize, fileBacked: v.fileBacked * v.pageSize, anonymous: v.anonymous * v.pageSize };
}

/**
 * Share of app memory counted as room. macOS compresses idle app memory about 2:1 (on 9 Dec 2026 it fitted 5.5 GB
 * into 2.3 GB while loading the 30B, with no swap); a quarter assumes it compresses only half of it.
 */
export const COMPRESSIBLE_SHARE = 0.25;

export interface Available {
  bytes: number;
  free: number;
  cachedFiles: number;
  compressible: number;
}

/**
 * Memory a new load can have: free pages, the cached files macOS drops at once (file-backed and purgeable pages),
 * and a quarter of app memory it can compress. Inactive and speculative pages are not added on top: every one of
 * them is already a file-backed or an anonymous page, so adding them would count the same memory twice.
 */
export function availableMemory(vm: VmStat): Available {
  const cachedFiles = vm.fileBacked + vm.purgeable;
  const compressible = Math.max(0, vm.anonymous - vm.purgeable) * COMPRESSIBLE_SHARE;
  return { bytes: vm.free + cachedFiles + compressible, free: vm.free, cachedFiles, compressible };
}

// ---------------------------------------------------------------- what the model needs

/** What Ollama says about a pulled model: its file size and the attention sizes the KV cache grows with. */
export interface ModelFacts {
  weightsBytes: number;
  layers: number;
  kvHeads: number;
  keyLength: number;
  valueLength: number;
}

export const KvCacheTypeSchema = z.enum(["f16", "q8_0", "q4_0"]);
export type KvCacheType = z.infer<typeof KvCacheTypeSchema>;
/** Bytes per cached value: q8_0 and q4_0 store blocks of 32 with a 2-byte scale. */
const KV_BYTES: Record<KvCacheType, number> = { f16: 2, q8_0: 34 / 32, q4_0: 18 / 32 };

/** Room for the compute buffers. Measured 0.15 GB for the 30B at 16384 tokens on 9 Dec 2026; 0.5 leaves a margin. */
export const WORKING_BYTES = 0.5 * GB;

/**
 * Where the numbers came from, kept short: the doctor line is one contract line of at most 300 characters
 * (DoctorResultSchema), and the summary must fit with the longest of these and large numbers.
 */
export const KV_SOURCES = {
  brainEnv: "OLLAMA_KV_CACHE_TYPE",
  running: "running Ollama",
  ollamaDefault: "Ollama default",
  assumed: "assumed",
} as const;
export const GPU_SOURCES = { sysctl: "iogpu.wired_limit_mb", metal: "Metal default" } as const;

export interface Need {
  bytes: number;
  /** Where the number came from, for the doctor line. */
  source: string;
}

export function kvCacheBytes(facts: ModelFacts, numCtx: number, type: KvCacheType): number {
  return numCtx * facts.layers * facts.kvHeads * (facts.keyLength + facts.valueLength) * KV_BYTES[type];
}

export function needFromOllama(facts: ModelFacts, numCtx: number, kv: { type: KvCacheType; source: string }): Need {
  const cache = kvCacheBytes(facts, numCtx, kv.type);
  return {
    bytes: facts.weightsBytes + cache + WORKING_BYTES,
    source: `weights ${gb(facts.weightsBytes)} + KV ${gb(cache)} for ${numCtx} tokens at ${kv.type} (${kv.source}) + working ${gb(WORKING_BYTES)}, from Ollama`,
  };
}

export function needFromName(model: string, why: string): Need {
  return { bytes: modelMemoryGb(model) * GB, source: `guessed from the name, ${why}` };
}

export function needFromOverride(gbValue: number): Need {
  return { bytes: gbValue * GB, source: "QWEN_MIN_FREE_GB" };
}

// ---------------------------------------------------------------- the verdict

export interface GpuLimit {
  bytes: number;
  source: string;
}

export interface MemoryInputs {
  need: Need;
  /** Undefined when vm_stat could not be read. */
  available?: Available | undefined;
  /** Undefined when the GPU limit could not be read. */
  gpu?: GpuLimit | undefined;
}

export type MemoryVerdict =
  /** `shortBytes`: how much more than is available now macOS has to free, by compressing or swapping; 0 when it fits. */
  | { ok: true; summary: string; tighter: "memory" | "gpu" | undefined; shortBytes: number }
  | { ok: false; summary: string; tighter: "gpu"; message: string };

/**
 * Compares what the model needs with the memory a load can have and with the GPU's working-set limit, and names
 * the tighter of the two. Only the GPU limit refuses: Metal will not hold more than that. Short memory never does:
 * macOS makes room when the model loads, by compressing app memory and swapping a little, as it did on 9 Dec when
 * the guard refused at 18.4 of 18.6 GB and the same load straight into Ollama worked. With nothing readable it is ok.
 */
export function judgeMemory(model: string, inputs: MemoryInputs): MemoryVerdict {
  const { need, available, gpu } = inputs;
  const parts = [
    available
      ? `available ${gb(available.bytes)} GB (vm_stat: free ${gb(available.free)} + cached files ${gb(available.cachedFiles)} + quarter of app memory ${gb(available.compressible)})`
      : "available memory unreadable",
    `needs ${gb(need.bytes)} GB (${need.source})`,
    gpu ? `GPU limit ${gb(gpu.bytes)} GB (${gpu.source})` : "GPU limit unreadable",
  ];
  const limits = [
    ...(available ? [{ kind: "memory" as const, bytes: available.bytes }] : []),
    ...(gpu ? [{ kind: "gpu" as const, bytes: gpu.bytes }] : []),
  ];
  if (limits.length === 0) return { ok: true, summary: parts.join("; "), tighter: undefined, shortBytes: 0 };
  const tightest = limits.reduce((a, b) => (b.bytes < a.bytes ? b : a));
  const shortBytes = available ? Math.max(0, need.bytes - available.bytes) : 0;
  const summary = [
    ...parts,
    limits.length === 2 ? `tighter: ${tightest.kind === "gpu" ? "GPU" : "memory"}` : undefined,
    shortBytes > 0 ? `short ${gb(shortBytes)} GB` : undefined,
  ]
    .filter(Boolean)
    .join("; ");
  if (!gpu || need.bytes <= gpu.bytes) return { ok: true, summary, tighter: tightest.kind, shortBytes };
  const message = `${model} needs about ${gb(need.bytes)} GB, more than the ${gb(gpu.bytes)} GB the GPU may use. Closing apps will not help: use a smaller model or a lower QWEN_NUM_CTX.`;
  return { ok: false, summary, tighter: "gpu", message };
}

// ---------------------------------------------------------------- reading the real numbers

export interface MemoryProbe {
  inputs(model: string): Promise<MemoryInputs>;
}

/** The KV cache type the running Ollama was started with, read from its environment. */
export function kvTypeFromEnvironment(text: string): KvCacheType | undefined {
  const parsed = KvCacheTypeSchema.safeParse(/(?:^|\s)OLLAMA_KV_CACHE_TYPE=(\S+)/.exec(text)?.[1]);
  return parsed.success ? parsed.data : undefined;
}

/**
 * The real numbers on this Mac, read only. The model's size comes from Ollama, and the name-based guess is used
 * only when Ollama does not answer. QWEN_MIN_FREE_GB, when set, replaces what the model needs.
 */
export function createMemoryProbe(options: {
  numCtx: number;
  ollamaHost: string;
  overrideGb?: number | undefined;
  ollama: { modelFacts?(model: string): Promise<ModelFacts | undefined> };
  env: (name: string) => string | undefined;
  run?: Runner;
  platform?: NodeJS.Platform;
}): MemoryProbe {
  const run = options.run ?? defaultRun;
  const onMac = (options.platform ?? process.platform) === "darwin";
  let metalDefault: Promise<number | undefined> | undefined;

  async function available(): Promise<Available | undefined> {
    if (!onMac) return undefined;
    try {
      return availableMemory(parseVmStat(await run("/usr/bin/vm_stat", [])));
    } catch {
      return undefined;
    }
  }

  async function gpu(): Promise<GpuLimit | undefined> {
    if (!onMac) return undefined;
    const set = Number((await run("/usr/sbin/sysctl", ["-n", "iogpu.wired_limit_mb"]).catch(() => "")).trim());
    if (set > 0) return { bytes: set * 1024 ** 2, source: GPU_SOURCES.sysctl };
    // The default does not change while the Mac is up, and Swift takes about a second, so it is read once.
    metalDefault ??= run("/usr/bin/swift", ["-e", "import Metal; print(MTLCreateSystemDefaultDevice()?.recommendedMaxWorkingSetSize ?? 0)"])
      .then((out) => Number(out.trim()) || undefined)
      .catch(() => undefined);
    const bytes = await metalDefault;
    return bytes ? { bytes, source: GPU_SOURCES.metal } : undefined;
  }

  async function kvType(): Promise<{ type: KvCacheType; source: string }> {
    const own = KvCacheTypeSchema.safeParse(options.env("OLLAMA_KV_CACHE_TYPE"));
    if (own.success) return { type: own.data, source: KV_SOURCES.brainEnv };
    try {
      const port = new URL(options.ollamaHost).port || "11434";
      const pid = (await run("/usr/sbin/lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"])).split("\n").find(Boolean);
      if (pid) {
        const type = kvTypeFromEnvironment(await run("/bin/ps", ["eww", "-o", "command=", "-p", pid.trim()]));
        return type ? { type, source: KV_SOURCES.running } : { type: "f16", source: KV_SOURCES.ollamaDefault };
      }
    } catch {
      // Falls through to the largest cache, so the guess errs on the safe side.
    }
    return { type: "f16", source: KV_SOURCES.assumed };
  }

  async function need(model: string): Promise<Need> {
    if (options.overrideGb !== undefined) return needFromOverride(options.overrideGb);
    const facts = await options.ollama.modelFacts?.(model).catch(() => undefined);
    if (!facts) return needFromName(model, "Ollama gave no size");
    return needFromOllama(facts, options.numCtx, await kvType());
  }

  return {
    async inputs(model) {
      const [n, a, g] = await Promise.all([need(model), available(), gpu()]);
      return { need: n, available: a, gpu: g };
    },
  };
}

/**
 * "offload now", "free up memory", and the ordinary ways of saying the same as a whole message: with "can you",
 * "hey", "bro" or "please" in front, "it" or "the model" after, and "thanks" or a question mark at the end.
 * A sentence that only mentions offloading, or asks for something else as well, is not the command.
 */
const LEAD = String.raw`(?:(?:hey|ok(?:ay)?|so|bro|please|just|can\s+you|could\s+you|would\s+you|will\s+you)[\s,]+)*`;
const ACT = String.raw`(?:(?:offload|unload)(?:\s+(?:it|yourself|the\s+model|qwen|the\s+qwen\s+model|the\s+30b))?(?:\s+(?:from|out\s+of)\s+(?:the\s+)?memory)?(?:\s+(?:now|please))?|free\s+up\s+(?:the\s+|some\s+)?(?:memory|ram)(?:\s+now)?)`;
const TAIL = String.raw`(?:[\s,]+(?:please|thanks|thank\s+you|bro|now))*`;
const OFFLOAD = new RegExp(String.raw`^\s*${LEAD}${ACT}${TAIL}\s*[.!?]*\s*$`, "i");

export function isOffloadCommand(message: string): boolean {
  return OFFLOAD.test(message);
}
