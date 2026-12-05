import type { Logger } from "@assistant/mcp-server";
import type { CursorStore } from "../watcher.js";
import type { PushMessage, PushSender } from "../push.js";

export function fakePush(options: { failTimes?: number } = {}): PushSender & { sent: PushMessage[]; attempts: number } {
  let failures = options.failTimes ?? 0;
  const fake = {
    sent: [] as PushMessage[],
    attempts: 0,
    async send(message: PushMessage) {
      fake.attempts += 1;
      if (failures > 0) {
        failures -= 1;
        throw new Error("push is down");
      }
      fake.sent.push(message);
    },
  };
  return fake;
}

export function memoryCursor(initial?: number): CursorStore & { value: number | undefined } {
  const store = {
    value: initial,
    read: () => store.value,
    write: (n: number) => void (store.value = n),
  };
  return store;
}

/** A logger that remembers everything it was given, so tests can search it. */
export function recordingLog(): Logger & { lines: string[] } {
  const lines: string[] = [];
  const add = (level: string, message: string, meta?: Record<string, unknown>) =>
    void lines.push(`${level} ${message} ${JSON.stringify(meta ?? {})}`);
  return {
    lines,
    debug: (m, meta) => add("debug", m, meta),
    info: (m, meta) => add("info", m, meta),
    warn: (m, meta) => add("warn", m, meta),
    error: (m, meta) => add("error", m, meta),
  };
}
