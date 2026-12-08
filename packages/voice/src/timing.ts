import type { Logger } from "@assistant/mcp-server";
import { z } from "zod";

/** Milliseconds per named step, for example { convert: 120, whisper: 1800 }. Names and numbers only, never text. */
export type Steps = Record<string, number>;

/** Times named steps. The clock is a parameter so tests do not depend on real time. */
export class StepTimer {
  private readonly done: Steps = {};
  constructor(private readonly clock: () => number = () => performance.now()) {}

  async time<T>(name: string, work: () => Promise<T>): Promise<T> {
    const started = this.clock();
    try {
      return await work();
    } finally {
      this.done[name] = Math.round(this.clock() - started);
    }
  }

  steps(): Steps {
    return { ...this.done };
  }
}

/** The only step names a report may use, so a name cannot carry text. */
export const TIMING_STEPS = ["record", "apple", "whisper", "brain_first_token", "speech_first"] as const;

/**
 * What the Mac helper and live voice report after a question. Step names are a fixed list and the values
 * are numbers, so a transcript cannot ride along in a timing report.
 */
export const TimingsRequestSchema = z.object({
  source: z.enum(["mac", "live", "phone"]),
  engine: z.enum(["apple", "apple_english", "whisper"]).optional(),
  steps: z.partialRecord(z.enum(TIMING_STEPS), z.number().min(0).max(600_000)),
});
export type TimingsRequest = z.infer<typeof TimingsRequestSchema>;

/** One log line per voice question. Timings only. */
export function logTimings(log: Pick<Logger, "info"> | undefined, source: string, steps: Steps, extra: Record<string, string | number> = {}): void {
  const total = Object.values(steps).reduce((sum, ms) => sum + ms, 0);
  const line = Object.entries(steps).map(([name, ms]) => `${name} ${ms}ms`).join(", ");
  log?.info(`voice timings (${source}): ${line || "none"}`, { source, steps, total, ...extra });
}
