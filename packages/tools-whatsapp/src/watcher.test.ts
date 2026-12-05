import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { priorityListOf } from "./priority.js";
import { openWhatsAppReader } from "./reader.js";
import { fakePush, memoryCursor, recordingLog } from "./testing/fakes.js";
import { createFixtureDb, LEYLA, PARSA, SALES_GROUP, type FixtureDb } from "./testing/fixture-db.js";
import { createWatcher, PUSH_BODY, watchOnce, type WatcherDeps } from "./watcher.js";

let fixture: FixtureDb;
afterEach(() => {
  vi.useRealTimers();
  fixture?.close();
});

function setup(options: { cursor?: number | "now"; pushFails?: number } = {}) {
  fixture = createFixtureDb();
  const push = fakePush(options.pushFails === undefined ? {} : { failTimes: options.pushFails });
  const startAt = options.cursor === "now" || options.cursor === undefined ? 9 : options.cursor;
  const cursor = memoryCursor(startAt);
  const log = recordingLog();
  const deps: WatcherDeps = {
    reader: () => openWhatsAppReader(fixture.path),
    priority: () => priorityListOf([{ name: "Leyla", phone: "+90 555 111 0002" }, { name: "Parsa", phone: "905551110001" }]),
    push,
    cursor,
    log,
  };
  return { deps, push, cursor, log };
}

describe("whatsapp watcher", () => {
  it("first run starts from now and pushes nothing for old messages", async () => {
    fixture = createFixtureDb();
    const push = fakePush();
    const cursor = memoryCursor(undefined);
    const deps: WatcherDeps = { ...setup().deps, push, cursor };
    await watchOnce(deps);
    expect(push.sent).toEqual([]);
    expect(cursor.value).toBe(9);
  });

  it("a priority message pushes once with a generic body: no name, no number, no message text", async () => {
    const { deps, push } = setup();
    fixture.addMessage({ chat: LEYLA, text: "my secret address is 12 Rose Street", at: "2026-12-05T08:00:00Z" });
    const result = await watchOnce(deps);
    expect(result).toEqual({ seen: 1, pushed: 1 });
    expect(push.sent).toEqual([{ title: "WhatsApp", body: PUSH_BODY, threadId: "whatsapp-priority" }]);
    expect(JSON.stringify(push.sent)).not.toMatch(/Rose|Leyla|905551110002/);
  });

  it("a message from someone not on the priority list pushes nothing", async () => {
    const { deps, push, cursor } = setup();
    fixture.addMessage({ chat: "905551110003@s.whatsapp.net", text: "hello", at: "2026-12-05T08:00:00Z" });
    fixture.addMessage({ chat: SALES_GROUP, text: "stranger in group", at: "2026-12-05T08:01:00Z", member: 2 });
    await watchOnce(deps);
    expect(push.sent).toEqual([]);
    expect(cursor.value).toBe(11);
  });

  it("a priority person's message in a group still pushes, by sender", async () => {
    const { deps, push } = setup();
    fixture.addMessage({ chat: SALES_GROUP, text: "from Parsa in the group", at: "2026-12-05T08:00:00Z", member: 1 });
    await watchOnce(deps);
    expect(push.sent.map((p) => p.body)).toEqual([PUSH_BODY]);
  });

  it("my own messages never push", async () => {
    const { deps, push } = setup();
    fixture.addMessage({ chat: LEYLA, text: "I replied", at: "2026-12-05T08:00:00Z", fromMe: true });
    await watchOnce(deps);
    expect(push.sent).toEqual([]);
  });

  it("several messages from one priority sender in a minute give one push", async () => {
    const { deps, push } = setup();
    for (const at of ["08:00:00", "08:00:10", "08:00:20"]) fixture.addMessage({ chat: LEYLA, text: "hi", at: `2026-12-05T${at}Z` });
    await watchOnce(deps);
    expect(push.sent).toHaveLength(1);
  });

  it("does not push the same message again on the next check", async () => {
    const { deps, push } = setup();
    fixture.addMessage({ chat: LEYLA, text: "hi", at: "2026-12-05T08:00:00Z" });
    await watchOnce(deps);
    await watchOnce(deps);
    expect(push.sent).toHaveLength(1);
  });

  it("a failed push is retried on the next check and the message is not lost", async () => {
    const { deps, push, cursor } = setup({ pushFails: 1 });
    fixture.addMessage({ chat: LEYLA, text: "hi", at: "2026-12-05T08:00:00Z" });
    await watchOnce(deps);
    expect(push.sent).toEqual([]);
    expect(cursor.value).toBe(9);
    await watchOnce(deps);
    expect(push.sent.map((p) => p.body)).toEqual([PUSH_BODY]);
  });

  it("starts again from now when the database has been reset to fewer messages", async () => {
    const { deps, push, cursor } = setup({ cursor: 500 });
    await watchOnce(deps);
    expect(cursor.value).toBe(9);
    expect(push.sent).toEqual([]);
  });

  it("logs only counts, never names or message text", async () => {
    const { deps, log } = setup();
    fixture.addMessage({ chat: PARSA, text: "confidential words", at: "2026-12-05T08:00:00Z" });
    await watchOnce(deps);
    const logged = log.lines.join("\n");
    expect(logged).toContain("checked new messages");
    expect(logged).not.toMatch(/confidential|Parsa|Leyla/);
  });

  it("a priority message reaches the push within a minute of arriving", async () => {
    vi.useFakeTimers();
    const { deps, push } = setup();
    const watcher = createWatcher(deps);
    watcher.start();
    await vi.advanceTimersByTimeAsync(1_000);
    fixture.addMessage({ chat: LEYLA, text: "urgent", at: "2026-12-05T08:00:00Z" });
    await vi.advanceTimersByTimeAsync(59_000);
    watcher.stop();
    expect(push.sent).toHaveLength(1);
  });

  it("the watcher keeps running after a failed check and reports the error", async () => {
    vi.useFakeTimers();
    const { deps } = setup();
    let broken = true;
    const watcher = createWatcher({ ...deps, reader: () => (broken ? (() => { throw new Error("db locked"); })() : openWhatsAppReader(fixture.path)) }, { intervalMs: 30_000 });
    watcher.start();
    await vi.advanceTimersByTimeAsync(1);
    expect(watcher.status().lastError).toBe("db locked");
    broken = false;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(watcher.status()).toMatchObject({ lastError: undefined, running: true });
    watcher.stop();
  });

  it("a priority message pushes within two seconds when the database file changes, without waiting for the timer", async () => {
    const { deps, push } = setup();
    const watcher = createWatcher(deps, { intervalMs: 600_000, watchDir: dirname(fixture.path), watchPrefix: "ChatStorage.sqlite" });
    watcher.start();
    await new Promise((r) => setTimeout(r, 200));
    fixture.addMessage({ chat: LEYLA, text: "live", at: "2026-12-05T08:00:00Z" });
    const deadline = Date.now() + 2_000;
    while (push.sent.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    watcher.stop();
    expect(push.sent).toHaveLength(1);
  });

  it("changes to other files in the folder do not trigger a check", async () => {
    const { deps } = setup();
    let opened = 0;
    const watcher = createWatcher({ ...deps, reader: () => (opened++, openWhatsAppReader(fixture.path)) }, {
      intervalMs: 600_000,
      watchDir: dirname(fixture.path),
      watchPrefix: "ChatStorage.sqlite",
    });
    watcher.start();
    // macOS replays file events from just before the watch began; let them settle first.
    await new Promise((r) => setTimeout(r, 1_200));
    const before = opened;
    writeFileSync(join(dirname(fixture.path), "unrelated.txt"), "x");
    await new Promise((r) => setTimeout(r, 700));
    watcher.stop();
    expect(opened).toBe(before);
  });
});
