/**
 * What Majed actually heard of a live voice answer he cut off. The worker sends
 * the text that was played; the brain shortens the stored answer to it, so the
 * next turn's context holds only what he heard. It can only shorten: the text
 * must be how the stored answer, or everything the turn streamed, starts, for
 * the owner's own latest turn, once,
 * soon after the turn. It touches nothing but that turn's answer and stop reason.
 */
import type { Caller } from "@assistant/mcp-server";
import type { LocalStore } from "./local-store.js";

/** How long after a turn finished its spoken text is still taken. Speech is cut off seconds after, not minutes. */
export const SPOKEN_WINDOW_MS = 10 * 60 * 1000;

/** Thinking is never part of an answer, even cut off before its closing tag. */
export function withoutThinking(text: string): string {
  return text.replace(/<think>[\s\S]*?(?:<\/think>|$)/g, "");
}

/**
 * Spaces are left out of the comparison: the worker joins a turn's rounds with no break ("Let me check.You have"),
 * the brain with a blank line, and the synchronized transcript evens out spacing. Words still have to match.
 */
const compact = (text: string) => withoutThinking(text).replace(/\s+/g, "");

/** True when `spoken`, cleaned like the stored answer, is how `text` starts. */
export function isSpokenPrefix(spoken: string, text: string): boolean {
  return compact(text).startsWith(compact(spoken));
}

export type SpokenResult =
  | { ok: true; answer: string }
  | { ok: false; status: 403 | 404 | 409 | 422; code: "forbidden" | "not_found" | "stale" | "invalid_payload"; message: string };

/** Turns that ended with an answer. An error or a refusal has nothing that was spoken from the model. */
const SPOKEN_FROM: ReadonlySet<string> = new Set(["answered", "step_cap", "interrupted"]);

export function recordSpoken(store: LocalStore, caller: Caller, turnId: string, spoken: string, now: Date): SpokenResult {
  if (caller.role !== "owner") return { ok: false, status: 403, code: "forbidden", message: "Only Majed's live voice can say what was heard." };
  // Nothing heard means nothing played, and LiveKit reports nothing then; an empty report would only erase the answer.
  if (!compact(spoken)) return { ok: false, status: 422, code: "invalid_payload", message: "The spoken text is empty." };
  const turn = store.spokenCandidate(turnId);
  if (!turn || turn.userId !== caller.userId || turn.finishedAt === null || turn.answer === null) {
    return { ok: false, status: 404, code: "not_found", message: "There is no such turn." };
  }
  if (turn.spokenAt !== null) return { ok: false, status: 409, code: "stale", message: "What was heard of this turn is already recorded." };
  if (store.latestTurnId(turn.conversationId) !== turnId) return { ok: false, status: 409, code: "stale", message: "Only the latest turn of a conversation can be shortened." };
  if (now.getTime() - new Date(turn.finishedAt).getTime() > SPOKEN_WINDOW_MS) return { ok: false, status: 409, code: "stale", message: "That turn is too old to shorten." };
  if (!SPOKEN_FROM.has(turn.stopReason ?? "")) return { ok: false, status: 409, code: "stale", message: "That turn did not end with an answer." };
  // The stored answer is only the last round (or Claude's final result); text spoken before a tool call is in what
  // the turn streamed, which the local store keeps for this check.
  if (!isSpokenPrefix(spoken, turn.answer) && !(turn.streamed && isSpokenPrefix(spoken, turn.streamed))) {
    return { ok: false, status: 422, code: "invalid_payload", message: "The spoken text is not how the answer started." };
  }
  const answer = withoutThinking(spoken).trim();
  // The store checks "only once" again in the same statement, so two calls at the same moment cannot both win.
  if (!store.recordSpoken(turnId, answer, now.toISOString())) return { ok: false, status: 409, code: "stale", message: "What was heard of this turn is already recorded." };
  return { ok: true, answer };
}
