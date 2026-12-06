import { localParts, toMinutes, type SummaryConfig } from "./config.js";
import type { Notifier } from "./push.js";
import { buildPrompt } from "./prompt.js";

export type RunStatus = "sent" | "sent_without_push" | "not_due" | "too_late" | "already_sent" | "failed" | "busy";
export interface RunResult {
  status: RunStatus;
  /** Why it did not go out, in plain words. Never contains summary text. */
  detail?: string;
}

export interface SummaryState {
  /** The last day (YYYY-MM-DD, Majed's zone) a summary was written. */
  lastDay(): string | undefined;
  markSent(day: string): void;
}

export interface Ask {
  /** Asks the brain to write the summary. `ok` is false when the brain did not finish an answer. */
  (prompt: string): Promise<{ ok: boolean; answer: string }>;
}

export interface RunDeps {
  config: SummaryConfig;
  now: () => Date;
  state: SummaryState;
  ask: Ask;
  notifier: Notifier | undefined;
  /** True once a Teams sign-in exists. Until then Teams is not mentioned at all. */
  teamsSignedIn: () => Promise<boolean>;
  log: (message: string, meta?: Record<string, unknown>) => void;
}

const LABEL = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Istanbul", weekday: "long", day: "numeric", month: "long", year: "numeric" });

/** One tick. The launchd job calls it every ten minutes; it only does anything once a day, inside the window. */
export async function runSummary(deps: RunDeps, options: { force?: boolean } = {}): Promise<RunResult> {
  const now = deps.now();
  const { day, minutes } = localParts(now);
  if (!options.force) {
    if (deps.state.lastDay() === day) return { status: "already_sent" };
    if (minutes < toMinutes(deps.config.time)) return { status: "not_due" };
    if (minutes > toMinutes(deps.config.latest)) return { status: "too_late", detail: "Past the latest time, so today's summary is skipped." };
  }

  const prompt = buildPrompt({ teamsSignedIn: await deps.teamsSignedIn() }, LABEL.format(now));
  const result = await deps.ask(prompt).catch((error: unknown) => ({ ok: false, answer: "", error: error instanceof Error ? error.message : String(error) }));
  if (!result.ok || !result.answer.trim()) {
    deps.log("morning summary: the brain did not produce an answer", { detail: "error" in result ? String(result.error).slice(0, 200) : "empty or unfinished" });
    return { status: "failed", detail: "The brain did not produce a summary; it will try again at the next tick until the latest time." };
  }

  // The summary now exists as a conversation in the assistant, so today counts as done even if the push fails.
  deps.state.markSent(day);
  if (!deps.notifier) return { status: "sent_without_push", detail: "Kagu OS is not configured, so no push was sent." };
  try {
    // A fixed line: the summary holds private mail and WhatsApp text, which must never leave this Mac in a push.
    await deps.notifier.notify("Good morning", "Your morning summary is ready in the assistant.");
    return { status: "sent" };
  } catch (error) {
    deps.log("morning summary: written but the push failed", { detail: (error instanceof Error ? error.message : String(error)).slice(0, 200) });
    return { status: "sent_without_push", detail: "The summary is in the assistant, but the push did not go out." };
  }
}
