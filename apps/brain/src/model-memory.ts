/**
 * Keeping the local model's memory in check: the keep-alive setting, the
 * "offload now" command, and the free-memory check before a load.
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

/** Memory a model needs while loaded, in GB, guessed from its name. The 30B is about 18 GB, plus its context. */
export function modelMemoryGb(model: string): number {
  const size = /(\d+(?:\.\d+)?)b\b/i.exec(model);
  const params = size ? Number(size[1]) : 8;
  return params >= 20 ? 20 : params >= 12 ? 12 : 7;
}

/**
 * Memory the Mac could give to a new process, in bytes: free, inactive and speculative pages from vm_stat
 * (os.freemem leaves out the file cache and reads far too low, so it is not a fallback). Undefined when it
 * cannot be read; the caller then lets the load go ahead.
 */
export async function availableMemoryBytes(): Promise<number | undefined> {
  if (process.platform !== "darwin") return undefined;
  try {
    return parseVmStat((await exec("vm_stat", [], { timeout: 5000 })).stdout);
  } catch {
    return undefined;
  }
}

const pagesLine = (output: string, label: string): string | undefined => new RegExp(`Pages ${label}:\\s+(\\d+)`).exec(output)?.[1];

const found = (what: string) => z.string({ message: `vm_stat: no ${what}` }).transform(Number);
const VmStatSchema = z.object({
  pageSize: found("page size"),
  free: found("Pages free line"),
  inactive: found("Pages inactive line"),
  speculative: found("Pages speculative line"),
});

export function parseVmStat(output: string): number {
  const parsed = VmStatSchema.safeParse({
    pageSize: /page size of (\d+) bytes/.exec(output)?.[1],
    free: pagesLine(output, "free"),
    inactive: pagesLine(output, "inactive"),
    speculative: pagesLine(output, "speculative"),
  });
  if (!parsed.success) throw new Error(parsed.error.issues.map((i) => i.message).join("; "));
  const v = parsed.data;
  return (v.free + v.inactive + v.speculative) * v.pageSize;
}

export type MemoryVerdict =
  | { ok: true; freeGb: number | undefined; neededGb: number }
  | { ok: false; freeGb: number; neededGb: number; message: string };

/** With `freeBytes` undefined (it could not be read) the verdict is ok: a guard that cannot see does not block. */
export function judgeMemory(model: string, freeBytes: number | undefined, neededGb = modelMemoryGb(model)): MemoryVerdict {
  if (freeBytes === undefined) return { ok: true, freeGb: undefined, neededGb };
  const freeGb = Math.round((freeBytes / GB) * 10) / 10;
  if (freeGb >= neededGb) return { ok: true, freeGb, neededGb };
  return {
    ok: false,
    freeGb,
    neededGb,
    message: `There is not enough free memory to load ${model}: about ${freeGb} GB is free and it needs about ${neededGb} GB. Close something heavy, then ask again.`,
  };
}

/** "offload now", "free up memory", and a few ways of saying the same, as a whole message. */
const OFFLOAD =
  /^\s*(?:please\s+)?(?:(?:offload|unload)(?:\s+(?:the\s+)?(?:model|qwen))?(?:\s+now)?|free\s+up\s+(?:the\s+|some\s+)?memory(?:\s+now)?)(?:\s*,?\s*please)?\s*[.!]?\s*$/i;

export function isOffloadCommand(message: string): boolean {
  return OFFLOAD.test(message);
}
