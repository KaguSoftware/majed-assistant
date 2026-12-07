/**
 * Keeping the local model's memory in check: the keep-alive setting, the
 * "offload now" command, and the free-memory check before a load.
 */
import { execFile } from "node:child_process";
import { freemem } from "node:os";
import { promisify } from "node:util";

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

/** Memory a model needs while loaded, in GB, guessed from its name. The 30B is about 18 GB, plus its context. */
export function modelMemoryGb(model: string): number {
  const size = /(\d+(?:\.\d+)?)b\b/i.exec(model);
  const params = size ? Number(size[1]) : 8;
  return params >= 20 ? 20 : params >= 12 ? 12 : 7;
}

/**
 * Memory the Mac could give to a new process, in bytes. On macOS that is free, inactive and speculative pages
 * (os.freemem alone leaves out the file cache and reads far too low). Elsewhere it falls back to os.freemem.
 */
export async function availableMemoryBytes(): Promise<number> {
  if (process.platform === "darwin") {
    try {
      return parseVmStat((await exec("vm_stat", [], { timeout: 5000 })).stdout);
    } catch {
      /* fall through */
    }
  }
  return freemem();
}

export function parseVmStat(output: string): number {
  const pageSize = Number(/page size of (\d+) bytes/.exec(output)?.[1]);
  if (!pageSize) throw new Error("vm_stat: no page size");
  const pages = (label: string) => Number(new RegExp(`Pages ${label}:\\s+(\\d+)`).exec(output)?.[1] ?? 0);
  return (pages("free") + pages("inactive") + pages("speculative")) * pageSize;
}

export type MemoryVerdict =
  | { ok: true; freeGb: number; neededGb: number }
  | { ok: false; freeGb: number; neededGb: number; message: string };

export function judgeMemory(model: string, freeBytes: number, neededGb = modelMemoryGb(model)): MemoryVerdict {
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
  /^\s*(?:please\s+)?(?:(?:offload|unload)(?:\s+(?:the\s+)?(?:model|qwen))?(?:\s+now)?|free\s+up\s+(?:the\s+)?memory(?:\s+now)?)\s*[.!]?\s*$/i;

export function isOffloadCommand(message: string): boolean {
  return OFFLOAD.test(message);
}
