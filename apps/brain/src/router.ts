import type { Model } from "@assistant/mcp-server";

export interface Route {
  model: Model;
  /** The message with "ask Claude" removed. */
  text: string;
  /** Why this model: the default, Majed asked for Claude, or it is a coding task. */
  reason: "default" | "asked" | "task";
}

// "ask Claude" or "tell Claude" at the very start, then a space, punctuation or the end.
const ASK_CLAUDE = /^\s*(?:ask|tell)\s+claude(?=$|[\s,:;.!?\-–—])[\s,:;.!?\-–—]*/i;

/**
 * Who answers. Qwen, unless the message starts with "ask Claude" or
 * "tell Claude", or it is a coding task. Nothing else switches it: there is
 * no guessing about when to escalate.
 */
export function route(message: string, options: { task?: boolean } = {}): Route {
  if (options.task) return { model: "claude", text: message.trim(), reason: "task" };
  const match = ASK_CLAUDE.exec(message);
  if (!match) return { model: "qwen", text: message.trim(), reason: "default" };
  const rest = message.slice(match[0].length).trim();
  return { model: "claude", text: rest || message.trim(), reason: "asked" };
}

/**
 * Qwen's thinking mode: off for quick lookups, on for longer asks.
 * A caller can force either with `think` on the request.
 */
export function shouldThink(message: string, override?: boolean): boolean {
  return override ?? message.length > 280;
}
