/**
 * The all-chats watcher. Every tick it asks the reader for messages that
 * arrived since the last one it saw, and pushes when the sender is on the
 * priority list. Everyone else's messages wait for the morning summary.
 *
 * It stores one number: the id of the last message it handled, so a restart
 * does not repeat or miss pushes. It never reads, stores, logs or pushes
 * message text (the reader's watcher query does not even select it).
 */
import { mkdirSync, readFileSync, watch, writeFileSync, type FSWatcher } from "node:fs";
import { dirname, join } from "node:path";
import type { Logger } from "@assistant/mcp-server";
import { z } from "zod";
import type { PriorityList } from "./priority.js";
import type { PushSender } from "./push.js";
import type { WhatsAppReader } from "./reader.js";

export const CURSOR_FILE = "whatsapp-watcher.json";
/** Under a minute end to end, with time left for the push itself. */
export const DEFAULT_INTERVAL_MS = 30_000;
const BATCH = 200;

export interface CursorStore {
  read(): number | undefined;
  write(lastMessageId: number): void;
}

const CursorFile = z.object({ lastMessageId: z.number().int().nonnegative() });

export function fileCursorStore(dataDir: string): CursorStore {
  const path = join(dataDir, CURSOR_FILE);
  return {
    read() {
      try {
        return CursorFile.parse(JSON.parse(readFileSync(path, "utf8"))).lastMessageId;
      } catch {
        return undefined;
      }
    },
    write(lastMessageId) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify({ lastMessageId }));
    },
  };
}

/** What leaves this Mac: no name, no number, no text. Just that a priority message came. */
export const PUSH_TITLE = "WhatsApp";
export const PUSH_BODY = "The message you were waiting for came";
const PUSH_THREAD = "whatsapp-priority";

export interface WatcherDeps {
  reader: () => WhatsAppReader;
  priority: () => PriorityList;
  push: PushSender;
  cursor: CursorStore;
  log: Logger;
}

export interface TickResult {
  seen: number;
  pushed: number;
}

/** One pass. Opens the database fresh, so a WhatsApp restart never leaves a stale handle. */
export async function watchOnce(deps: WatcherDeps): Promise<TickResult> {
  const reader = deps.reader();
  try {
    const latest = reader.maxMessageId();
    const cursor = deps.cursor.read();
    // First run, or the database was reset: start from now rather than pushing history.
    if (cursor === undefined || cursor > latest) {
      deps.cursor.write(latest);
      return { seen: 0, pushed: 0 };
    }

    const incoming = reader.incomingSince(cursor, BATCH);
    const priority = deps.priority();
    // One push per priority sender per tick, however many messages they sent.
    const pending = new Map<string, { firstId: number }>();
    for (const message of incoming) {
      if (!priority.match(message.senderNumber)) continue;
      const key = message.senderNumber ?? message.chatJid;
      if (!pending.has(key)) pending.set(key, { firstId: message.id });
    }

    let pushed = 0;
    for (const { firstId } of pending.values()) {
      try {
        await deps.push.send({ title: PUSH_TITLE, body: PUSH_BODY, threadId: PUSH_THREAD });
      } catch (error) {
        // Resume from just before this sender's first message, so nothing is missed.
        // A sender pushed earlier in this pass may be pushed again; that beats a missed message.
        deps.log.warn("whatsapp watcher: push failed, will retry", { reason: error instanceof Error ? error.message : "unknown" });
        deps.cursor.write(firstId - 1);
        return { seen: incoming.length, pushed };
      }
      pushed += 1;
    }
    const last = incoming.at(-1);
    if (last) deps.cursor.write(last.id);
    if (incoming.length > 0) deps.log.info("whatsapp watcher: checked new messages", { count: incoming.length, pushed });
    return { seen: incoming.length, pushed };
  } finally {
    reader.close();
  }
}

export interface WatcherStatus {
  running: boolean;
  lastOkAt: number | undefined;
  lastError: string | undefined;
}
export interface Watcher {
  start(): void;
  stop(): void;
  status(): WatcherStatus;
}

export interface WatcherOptions {
  intervalMs?: number;
  now?: () => number;
  /**
   * The folder holding ChatStorage.sqlite. WhatsApp writes new messages there,
   * so a change triggers a check at once. The timer stays as a safety net.
   */
  watchDir?: string;
  /** Only changes to files starting with this name count. */
  watchPrefix?: string;
}
/** Waits for a burst of writes to settle before checking. */
export const CHANGE_DEBOUNCE_MS = 300;

export function createWatcher(deps: WatcherDeps, options: WatcherOptions = {}): Watcher {
  const intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
  const now = options.now ?? Date.now;
  let timer: NodeJS.Timeout | undefined;
  let fileWatcher: FSWatcher | undefined;
  let debounce: NodeJS.Timeout | undefined;
  let running = false;
  let again = false;
  let lastOkAt: number | undefined;
  let lastError: string | undefined;
  const tick = async (): Promise<void> => {
    // A change that lands mid-check is checked again straight after.
    if (running) {
      again = true;
      return;
    }
    running = true;
    try {
      await watchOnce(deps);
      lastOkAt = now();
      lastError = undefined;
    } catch (error) {
      lastError = error instanceof Error ? error.message : "unknown";
      deps.log.warn("whatsapp watcher: check failed", { reason: error instanceof Error ? error.message : "unknown" });
    } finally {
      running = false;
    }
    if (again) {
      again = false;
      await tick();
    }
  };
  return {
    start() {
      if (timer) return;
      void tick();
      timer = setInterval(() => void tick(), intervalMs);
      timer.unref();
      if (options.watchDir) {
        const prefix = options.watchPrefix ?? "";
        try {
          fileWatcher = watch(options.watchDir, (_event, filename) => {
            if (filename && !String(filename).startsWith(prefix)) return;
            clearTimeout(debounce);
            debounce = setTimeout(() => void tick(), CHANGE_DEBOUNCE_MS);
            debounce.unref();
          });
          fileWatcher.on("error", () => deps.log.warn("whatsapp watcher: file watching stopped, using the timer only"));
          fileWatcher.unref();
        } catch {
          deps.log.warn("whatsapp watcher: cannot watch the database folder, using the timer only");
        }
      }
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = undefined;
      clearTimeout(debounce);
      fileWatcher?.close();
      fileWatcher = undefined;
    },
    status: () => ({ running: timer !== undefined, lastOkAt, lastError }),
  };
}
