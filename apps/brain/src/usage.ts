/** The daily limit on how much of the Claude subscription the assistant may use. */
import type { LocalStore } from "./local-store.js";
import { TIME_ZONE } from "./time-words.js";

export interface ClaudeBudgetStatus {
  allowed: boolean;
  runs: number;
  maxRuns: number;
  /** What finished runs cost today, as Claude Code reports it. */
  costUsd: number;
  maxUsd: number;
  /** Shown to Majed when the limit is reached. */
  message: string | undefined;
}

export interface ClaudeBudgetLimits {
  maxRuns: number;
  maxUsd: number;
  /** The most one run may spend. Defaults to the whole daily limit. */
  perRunUsd?: number;
}

export type ClaudeRunTicket =
  | { allowed: false; message: string }
  | {
      allowed: true;
      /** Pass to Claude Code as --max-budget-usd. */
      maxBudgetUsd: number;
      /** Call once when the run ends, with what it cost (0 if it never reported). */
      finish(costUsd: number): void;
    };

/** The calendar day in Majed's time zone, e.g. "2026-12-05". The limit resets at midnight there, whatever the Mac's zone. */
export function localDay(date: Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
}

/** Under this, a run is not worth starting. */
const MIN_RUN_USD = 0.01;

export class ClaudeBudget {
  /** Budget handed to runs that have not finished yet, so runs at the same time cannot overspend. */
  private reservedUsd = 0;

  constructor(
    private readonly store: LocalStore,
    private readonly limits: ClaudeBudgetLimits,
    private readonly now: () => Date = () => new Date(),
  ) {}

  status(): ClaudeBudgetStatus {
    const { runs, costUsd } = this.store.claudeUsage(localDay(this.now()));
    const { maxRuns, maxUsd } = this.limits;
    let message: string | undefined;
    if (runs >= maxRuns) {
      message = `Today's Claude limit is reached (${runs} of ${maxRuns} runs). It resets at midnight.`;
    } else if (costUsd >= maxUsd - MIN_RUN_USD) {
      message = `Today's Claude limit is reached ($${costUsd.toFixed(2)} of $${maxUsd.toFixed(2)}). It resets at midnight.`;
    } else if (costUsd + this.reservedUsd > maxUsd - MIN_RUN_USD) {
      message = "Claude is busy with other requests that may use the rest of today's limit. Try again when they finish.";
    }
    return { allowed: message === undefined, runs, maxRuns, costUsd, maxUsd, message };
  }

  /**
   * Starts a run if today's limit allows it. The run counts immediately, and
   * its budget is set aside until `finish`, so two runs at once cannot pass
   * either limit.
   */
  begin(turnId: string): ClaudeRunTicket {
    const status = this.status();
    if (!status.allowed) return { allowed: false, message: status.message ?? "Today's Claude limit is reached." };

    const left = this.limits.maxUsd - status.costUsd - this.reservedUsd;
    const maxBudgetUsd = Math.round(Math.min(left, this.limits.perRunUsd ?? this.limits.maxUsd) * 100) / 100;
    const at = this.now();
    const runId = this.store.recordClaudeRun({ day: localDay(at), at: at.toISOString(), turnId, costUsd: 0 });
    this.reservedUsd += maxBudgetUsd;

    let finished = false;
    return {
      allowed: true,
      maxBudgetUsd,
      finish: (costUsd) => {
        if (finished) return;
        finished = true;
        this.reservedUsd = Math.max(0, this.reservedUsd - maxBudgetUsd);
        this.store.setClaudeRunCost(runId, costUsd);
      },
    };
  }
}
