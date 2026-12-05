/** The daily limit on how much of the Claude subscription the assistant may use. */
import type { LocalStore } from "./local-store.js";

export interface ClaudeBudgetStatus {
  allowed: boolean;
  runs: number;
  maxRuns: number;
  costUsd: number;
  maxUsd: number;
  /** Shown to Majed when the limit is reached. */
  message: string | undefined;
}

/** The local calendar day, e.g. "2026-12-05". The limit resets at local midnight. */
export function localDay(date: Date): string {
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export class ClaudeBudget {
  constructor(
    private readonly store: LocalStore,
    private readonly limits: { maxRuns: number; maxUsd: number },
    private readonly now: () => Date = () => new Date(),
  ) {}

  status(): ClaudeBudgetStatus {
    const { runs, costUsd } = this.store.claudeUsage(localDay(this.now()));
    const { maxRuns, maxUsd } = this.limits;
    let message: string | undefined;
    if (runs >= maxRuns) {
      message = `Today's Claude limit is reached (${runs} of ${maxRuns} runs). It resets at midnight.`;
    } else if (costUsd >= maxUsd) {
      message = `Today's Claude limit is reached ($${costUsd.toFixed(2)} of $${maxUsd.toFixed(2)}). It resets at midnight.`;
    }
    return { allowed: message === undefined, runs, maxRuns, costUsd, maxUsd, message };
  }

  /** What one more run may spend: what is left of today, as a cap for the run itself. */
  remainingUsd(): number {
    return Math.max(0, this.limits.maxUsd - this.status().costUsd);
  }

  /** Counts a run. Called for every run that started, whether or not it succeeded. */
  record(turnId: string, costUsd: number): void {
    const at = this.now();
    this.store.recordClaudeRun({ day: localDay(at), at: at.toISOString(), turnId, costUsd });
  }
}
