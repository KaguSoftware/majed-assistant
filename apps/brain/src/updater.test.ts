import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { DEFAULT_TIMEOUT_MS, execTimeout, planFor, update, updateLocked, withLock, type Exec } from "./updater.js";

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

/** A fake shell: git answers from `state`, every other command is recorded and succeeds unless listed in `fail`. */
function fakeShell(state: { branch?: string; dirty?: string; head: string; remote: string; changed: string[]; ancestor?: boolean; isAncestor?: (a: string, b: string) => boolean }, fail: string[] = []) {
  const calls: string[] = [];
  const exec: Exec = async (cmd, args) => {
    const line = [cmd, ...args].join(" ");
    calls.push(line);
    if (fail.some((f) => line.includes(f))) throw new Error(`${line} failed`);
    if (cmd === "git") {
      const sub = args.slice(2);
      if (sub[0] === "rev-parse" && sub[1] === "--abbrev-ref") return `${state.branch ?? "main"}\n`;
      if (sub[0] === "status") return state.dirty ?? "";
      if (sub[0] === "fetch") return "";
      if (sub[0] === "rev-parse" && sub[1] === "HEAD") return `${state.head}\n`;
      if (sub[0] === "rev-parse" && sub[1] === "origin/main") return `${state.remote}\n`;
      if (sub[0] === "merge-base") {
        if (state.ancestor === false || (state.isAncestor && !state.isAncestor(sub[2]!, sub[3]!))) throw new Error("not an ancestor");
        return "";
      }
      if (sub[0] === "diff") return state.changed.join("\n");
      if (sub[0] === "merge") state.head = state.remote;
    }
    if (fail.some((f) => line.includes(f))) throw new Error(`${line} failed`);
    return "";
  };
  return { exec, calls };
}

/** Each test gets its own data folder, where the updater keeps what it has fully applied. */
function base(logs: string[] = []) {
  const dataDir = mkdtempSync(path.join(tmpdir(), "updater-"));
  dirs.push(dataDir);
  return { repo: "/r", uid: 501, pnpm: "pnpm", log: (line: string) => void logs.push(line), dataDir, now: () => 1_000_000 };
}

describe("updater: what a change needs", () => {
  it("updater: a brain change restarts only the brain", () => {
    expect(planFor(["apps/brain/src/qwen-loop.ts"])).toEqual({ install: false, rebuild: [], restartBrain: true, restartLive: false, reopenPushToTalk: false, reinstallAgents: false });
  });

  it("updater: a push-to-talk Swift change rebuilds and reopens it, without restarting the brain", () => {
    expect(planFor(["packages/voice/helper/Sources/push-to-talk/main.swift"])).toEqual({
      install: false,
      rebuild: ["packages/voice/helper"],
      restartBrain: false,
      restartLive: false,
      reopenPushToTalk: true,
      reinstallAgents: false,
    });
  });

  it("updater: a WhatsApp helper change rebuilds it and restarts the brain that starts it", () => {
    expect(planFor(["helpers/whatsapp-send/Sources/whatsapp-send-helper/main.swift"])).toMatchObject({ rebuild: ["helpers/whatsapp-send"], restartBrain: true });
  });

  it("updater: a new lockfile reinstalls and restarts the brain and live services", () => {
    expect(planFor(["pnpm-lock.yaml"])).toMatchObject({ install: true, restartBrain: true, restartLive: true });
  });

  it("updater: docs, tests and evals alone need nothing", () => {
    expect(planFor(["docs/HANDOFF.md", "apps/brain/src/router.test.ts", "evals/cases/dates.json"])).toEqual({
      install: false,
      rebuild: [],
      restartBrain: false,
      restartLive: false,
      reopenPushToTalk: false,
      reinstallAgents: false,
    });
  });

  it("updater: a new or changed launchd agent reruns autostart, last", async () => {
    expect(planFor(["packages/voice/launchd/com.majed.assistant.push-to-talk.plist"]).reinstallAgents).toBe(true);
    const { exec, calls } = fakeShell({ head: "aaa", remote: "bbb", changed: ["apps/brain/src/autostart.ts"] });
    await update({ ...base(), exec });
    expect(calls.at(-1)).toBe("pnpm run autostart");
  });

  it("updater: the prompt counts as a brain change", () => {
    expect(planFor(["prompts/system.md"]).restartBrain).toBe(true);
  });
});

describe("updater: a run", () => {
  it("updater: pulls fast-forward only, then rebuilds and reopens push-to-talk", async () => {
    const { exec, calls } = fakeShell({ head: "aaa", remote: "bbb", changed: ["packages/voice/helper/Sources/push-to-talk/Dictation.swift"] });
    const result = await update({ ...base(), exec });
    expect(result).toMatchObject({ updated: true, problems: [] });
    expect(calls).toContain("git -C /r merge --ff-only --quiet bbb");
    expect(calls).toContain("/bin/sh /r/packages/voice/helper/build.sh");
    expect(calls).toContain("open /r/packages/voice/helper/.build/PushToTalk.app");
    expect(calls.some((c) => c.includes("kickstart"))).toBe(false);
  });

  it("updater: restarts the brain after a brain change", async () => {
    const { exec, calls } = fakeShell({ head: "aaa", remote: "bbb", changed: ["apps/brain/src/brain.ts"] });
    await update({ ...base(), exec });
    expect(calls).toContain("launchctl kickstart -k gui/501/com.majed.assistant.brain");
  });

  it("updater: nothing new means nothing runs", async () => {
    const { exec, calls } = fakeShell({ head: "aaa", remote: "aaa", changed: [] });
    expect(await update({ ...base(), exec })).toEqual({ updated: false, problems: [] });
    expect(calls.some((c) => c.includes("merge --ff-only"))).toBe(false);
  });

  it("safety: a checkout with local changes is never pulled", async () => {
    const { exec, calls } = fakeShell({ dirty: " M apps/brain/src/brain.ts", head: "aaa", remote: "bbb", changed: ["apps/brain/src/brain.ts"] });
    expect((await update({ ...base(), exec })).skipped).toContain("local changes");
    expect(calls.some((c) => c.includes("fetch") || c.includes("merge"))).toBe(false);
  });

  it("safety: a checkout on another branch is never pulled", async () => {
    const { exec, calls } = fakeShell({ branch: "lane/x", head: "aaa", remote: "bbb", changed: [] });
    expect((await update({ ...base(), exec })).skipped).toContain("lane/x");
    expect(calls.some((c) => c.includes("merge"))).toBe(false);
  });

  it("safety: local commits not on GitHub are never overwritten", async () => {
    const { exec, calls } = fakeShell({ head: "aaa", remote: "bbb", changed: [], ancestor: false });
    expect((await update({ ...base(), exec })).skipped).toContain("not on GitHub");
    expect(calls.some((c) => c.includes("merge --ff-only"))).toBe(false);
  });

  it("updater: a failed push-to-talk build is reported and the old app is not closed", async () => {
    const { exec, calls } = fakeShell({ head: "aaa", remote: "bbb", changed: ["packages/voice/helper/build.sh"] }, ["packages/voice/helper/build.sh"]);
    const result = await update({ ...base(), exec });
    expect(result.problems[0]).toContain("rebuild packages/voice/helper");
    expect(calls.some((c) => c.startsWith("pkill"))).toBe(false);
  });

  it("updater: a dry run changes nothing", async () => {
    const { exec, calls } = fakeShell({ head: "aaa", remote: "bbb", changed: ["apps/brain/src/brain.ts"] });
    await update({ ...base(), exec, dryRun: true });
    expect(calls.some((c) => c.includes("merge --ff-only") || c.includes("kickstart"))).toBe(false);
  });
});

describe("updater: it never changes dependencies by itself", () => {
  const everything = ["pnpm-lock.yaml", "apps/brain/package.json", "apps/brain/launchd/com.majed.assistant.updater.plist", "packages/voice-live/src/worker.ts", "packages/voice/helper/build.sh"];

  it("safety: updater: the only pnpm commands a run makes are install --frozen-lockfile and run autostart", async () => {
    const { exec, calls } = fakeShell({ head: "aaa", remote: "bbb", changed: everything });
    await update({ ...base(), exec });
    const pnpm = calls.filter((c) => c.startsWith("pnpm "));
    expect(pnpm).toEqual(["pnpm install --frozen-lockfile", "pnpm run autostart"]);
  });

  it("updater: every step that runs a program has a timeout, so none can wait forever", async () => {
    const seen: Array<{ line: string; timeoutMs: number | undefined }> = [];
    const { exec } = fakeShell({ head: "aaa", remote: "bbb", changed: everything });
    const spy: Exec = async (cmd, args, options) => {
      seen.push({ line: [cmd, ...args].join(" "), timeoutMs: options?.timeoutMs });
      return exec(cmd, args, options);
    };
    await update({ ...base(), exec: spy });
    expect(seen.length).toBeGreaterThan(3);
    expect(seen.some((x) => x.line.startsWith("git ")) && seen.some((x) => x.line.startsWith("pkill"))).toBe(true);
    for (const s of seen) expect(s.timeoutMs, s.line).toBeGreaterThan(0);
  });
});


describe("updater: timeouts of the real exec", () => {
  it("updater: a call with no timeout of its own is still cut off after the default", () => {
    expect(execTimeout({})).toBe(DEFAULT_TIMEOUT_MS);
    expect(DEFAULT_TIMEOUT_MS).toBeGreaterThan(0);
    expect(execTimeout({ timeoutMs: 5 })).toBe(5);
  });
});

const fresh = (changed: string[]) => ({ state: { head: "aaa", remote: "bbb", changed }, logs: [] as string[] });
const restarts = (calls: string[]) => calls.filter((c) => /kickstart|^open |^pkill|run autostart/.test(c));

describe("updater: a failed step is retried and never restarts anything", () => {
  it("updater: a failed install stops the run before every restart and says FAIL once", async () => {
    const { state, logs } = fresh(["pnpm-lock.yaml", "apps/brain/src/brain.ts"]);
    const { exec, calls } = fakeShell(state, ["pnpm install"]);
    const result = await update({ ...base(logs), exec });
    expect(result).toMatchObject({ updated: false, notify: true });
    expect(result.problems[0]).toContain("pnpm install");
    expect(restarts(calls)).toEqual([]);
    expect(logs.filter((l) => l.startsWith("FAIL pnpm install"))).toHaveLength(1);
  });

  it("updater: after a failed install the next run, with no new commit, installs again", async () => {
    const { state } = fresh(["pnpm-lock.yaml"]);
    const fail = ["pnpm install"];
    const { exec, calls } = fakeShell(state, fail);
    const o = base();
    let t = 1_000_000;
    await update({ ...o, exec, now: () => t });
    fail.length = 0;
    calls.length = 0;
    t += 3_600_001;
    const second = await update({ ...o, exec, now: () => t });
    expect(calls).toContain("pnpm install --frozen-lockfile");
    expect(calls).toContain("launchctl kickstart -k gui/501/com.majed.assistant.brain");
    expect(second).toMatchObject({ updated: true, problems: [] });
  });

  it("updater: a failed build stops the run before every restart, and the next run builds again", async () => {
    const { state } = fresh(["packages/voice/helper/Sources/push-to-talk/Dictation.swift"]);
    const fail = ["packages/voice/helper/build.sh"];
    const { exec, calls } = fakeShell(state, fail);
    const o = base();
    let t = 1_000_000;
    await update({ ...o, exec, now: () => t });
    expect(restarts(calls)).toEqual([]);
    fail.length = 0;
    calls.length = 0;
    t += 3_600_001;
    await update({ ...o, exec, now: () => t });
    expect(calls).toContain("/bin/sh /r/packages/voice/helper/build.sh");
    expect(calls).toContain("open /r/packages/voice/helper/.build/PushToTalk.app");
  });

  it("updater: a failed restart stops the later restarts", async () => {
    const { state } = fresh(["pnpm-lock.yaml"]);
    const { exec, calls } = fakeShell(state, ["gui/501/com.majed.assistant.brain"]);
    const result = await update({ ...base(), exec });
    expect(result.problems).toHaveLength(1);
    expect(calls.some((c) => c.includes("livekit"))).toBe(false);
  });

  it("updater: when every step passes the applied commit is recorded and the next run does nothing", async () => {
    const { state } = fresh(["apps/brain/src/brain.ts"]);
    const { exec, calls } = fakeShell(state);
    const o = base();
    await update({ ...o, exec });
    expect(readFileSync(path.join(o.dataDir, "updater-state.json"), "utf8")).toContain('"applied":"bbb"');
    calls.length = 0;
    const again = await update({ ...o, exec });
    expect(again).toMatchObject({ updated: false, problems: [] });
    expect(calls.filter((c) => !c.startsWith("git "))).toEqual([]);
  });

  it("updater: a missing or broken state file plans from the commit before the fast-forward, not from nothing", async () => {
    for (const content of [undefined, "not json", '{"applied":42}']) {
      const { state } = fresh(["apps/brain/src/brain.ts"]);
      const { exec, calls } = fakeShell(state);
      const o = base();
      if (content !== undefined) writeFileSync(path.join(o.dataDir, "updater-state.json"), content);
      await update({ ...o, exec });
      expect(calls, String(content)).toContain("launchctl kickstart -k gui/501/com.majed.assistant.brain");
    }
  });

  it("updater: a failure is notified once per commit and step, not every five minutes", async () => {
    const { state } = fresh(["pnpm-lock.yaml"]);
    const { exec } = fakeShell(state, ["pnpm install"]);
    const o = base();
    let t = 1_000_000;
    const run = async () => update({ ...o, exec, now: () => (t += 3_600_001) });
    const first = await run();
    const second = await run();
    const third = await run();
    expect([first.notify, second.notify, third.notify]).toEqual([true, undefined, undefined]);
    expect(second.problems).toHaveLength(1);
  });
});

describe("updater: it shows life in the log", () => {
  it("updater: up to date is logged once, then at most once an hour, and again when the commit changes", async () => {
    const logs: string[] = [];
    const { state } = fresh([]);
    state.remote = "aaa";
    const { exec } = fakeShell(state);
    let now = 1_000_000;
    const o = { ...base(logs), now: () => now };
    await update({ ...o, exec });
    now += 300_000;
    await update({ ...o, exec });
    expect(logs.filter((l) => l.startsWith("up to date at aaa"))).toHaveLength(1);
    now += 3_600_000;
    await update({ ...o, exec });
    expect(logs.filter((l) => l.startsWith("up to date at aaa"))).toHaveLength(2);
    state.remote = "ccc";
    await update({ ...o, exec });
    await update({ ...o, exec });
    expect(logs.filter((l) => l.startsWith("up to date at ccc"))).toHaveLength(1);
  });
});

describe("updater: a dry run", () => {
  it("updater: a dry run with nothing new says it is up to date and writes no state", async () => {
    const logs: string[] = [];
    const { state } = fresh([]);
    state.remote = "aaa";
    const { exec } = fakeShell(state);
    const o = base(logs);
    await update({ ...o, exec, dryRun: true });
    expect(logs).toEqual(["up to date at aaa"]);
    expect(() => readFileSync(path.join(o.dataDir, "updater-state.json"), "utf8")).toThrow();
  });
});

describe("updater: no two runs at once", () => {
  const lockDir = () => {
    const dir = mkdtempSync(path.join(tmpdir(), "lock-"));
    dirs.push(dir);
    return dir;
  };
  const ps = (command: string): Exec => async () => command;
  const probe = (alive: (pid: number) => boolean, command = "node tsx src/updater.ts") => ({ isAlive: alive, exec: ps(command) });

  it("updater lock: a second run is refused while the first is alive and is an updater", async () => {
    const dir = lockDir();
    let inner: string | undefined;
    await withLock(dir, 111, probe(() => true), async () => {
      inner = await withLock(dir, 222, probe(() => true), async () => "ran").catch((e: Error) => e.message);
    });
    expect(inner).toMatch(/already running/);
  });

  it("updater lock: a lock of a dead pid is stale", async () => {
    const dir = lockDir();
    writeFileSync(path.join(dir, "updater.lock"), "999");
    expect(await withLock(dir, 222, probe(() => false), async () => "ran")).toBe("ran");
  });

  it("updater lock: a lock whose pid now runs something that is not an updater is stale", async () => {
    const dir = lockDir();
    writeFileSync(path.join(dir, "updater.lock"), "999");
    expect(await withLock(dir, 222, probe(() => true, "/bin/zsh -l"), async () => "ran")).toBe("ran");
  });

  it("updater lock: a lock file older than two hours is stale even when its pid is an alive updater", async () => {
    const dir = lockDir();
    const file = path.join(dir, "updater.lock");
    writeFileSync(file, "999");
    const old = new Date(Date.now() - 3 * 3_600_000);
    utimesSync(file, old, old);
    expect(await withLock(dir, 222, probe(() => true), async () => "ran")).toBe("ran");
  });

  it("updater lock: two starts at the same moment, only one wins", async () => {
    const dir = lockDir();
    const run = (pid: number) => withLock(dir, pid, probe(() => true), async () => { await new Promise((r) => setTimeout(r, 20)); return "ran"; }).catch(() => "refused");
    const results = await Promise.all([run(1), run(2)]);
    expect(results.sort()).toEqual(["ran", "refused"]);
  });

  it("updater lock: the lock file is removed after the run, even when it throws", async () => {
    const dir = lockDir();
    await withLock(dir, 1, probe(() => false), async () => { throw new Error("x"); }).catch(() => "");
    expect(existsSync(path.join(dir, "updater.lock"))).toBe(false);
  });

  it("updater lock: a run locked out logs one line, is not a failure, and a dry run does not take the lock", async () => {
    const dir = lockDir();
    writeFileSync(path.join(dir, "updater.lock"), "999");
    const logs: string[] = [];
    const { state } = fresh([]);
    state.remote = "aaa";
    const { exec } = fakeShell(state);
    const lock = { pid: 222, isAlive: () => true, exec: ps("node tsx src/updater.ts") };
    const out = await updateLocked({ ...base(logs), dataDir: dir, exec }, lock);
    expect(out).toMatchObject({ updated: false, problems: [] });
    expect(logs).toHaveLength(1);
    expect(logs[0]).not.toContain("FAIL");
    const dry = await updateLocked({ ...base(logs), dataDir: dir, exec, dryRun: true }, lock);
    expect(logs.at(-1)).toBe("up to date at aaa");
    expect(dry.problems).toEqual([]);
    expect(readFileSync(path.join(dir, "updater.lock"), "utf8")).toBe("999");
  });
});

describe("updater: its own agent", () => {
  it("updater: a pulled change to its own plist says to run pnpm run autostart", async () => {
    const logs: string[] = [];
    const { state } = fresh(["apps/brain/launchd/com.majed.assistant.updater.plist"]);
    const { exec } = fakeShell(state);
    await update({ ...base(logs), exec });
    expect(logs.some((l) => l.includes("the updater's own agent changed: run pnpm run autostart"))).toBe(true);
  });

  it("updater: a pulled change to its own plist also notifies, once", async () => {
    const { state } = fresh(["apps/brain/launchd/com.majed.assistant.updater.plist"]);
    const { exec } = fakeShell(state);
    const o = base();
    const first = await update({ ...o, exec });
    const second = await update({ ...o, exec });
    expect(first.notify).toBe(true);
    expect(first.notification?.text).toContain("pnpm run autostart");
    expect(second.notify).toBeUndefined();
  });
});

describe("updater: a failed helper build keeps the old app", () => {
  const WA = "/r/helpers/whatsapp-send/.build/WhatsAppSendHelper.app";
  const changed = ["helpers/whatsapp-send/Sources/whatsapp-send-helper/main.swift"];

  it("updater: a failed helper build puts the old app back, logs it, and restarts nothing", async () => {
    const logs: string[] = [];
    const { state } = fresh(changed);
    const { exec, calls } = fakeShell(state, ["helpers/whatsapp-send/build.sh"]);
    const o = base(logs);
    await update({ ...o, exec });
    const backup = calls.find((c) => c.startsWith(`ditto ${WA} `))?.slice(`ditto ${WA} `.length);
    expect(backup, "the old app is copied aside first").toContain(o.dataDir);
    expect(calls).toContain(`ditto ${backup} ${WA}`);
    expect(calls.findIndex((c) => c === `ditto ${backup} ${WA}`)).toBeGreaterThan(calls.findIndex((c) => c.endsWith("build.sh")));
    expect(logs.some((l) => l.includes("restored the old WhatsAppSendHelper.app"))).toBe(true);
    expect(restarts(calls)).toEqual([]);
    expect(existsSync(path.join(o.dataDir, "updater-backup"))).toBe(false);
  });

  it("updater: a successful helper build deletes the copy and does not restore it", async () => {
    const { state } = fresh(changed);
    const { exec, calls } = fakeShell(state);
    const o = base();
    await update({ ...o, exec });
    expect(calls.filter((c) => c.startsWith("ditto "))).toHaveLength(1);
    expect(existsSync(path.join(o.dataDir, "updater-backup"))).toBe(false);
  });

  it("updater: a failing step is not retried within the hour, and is retried after it", async () => {
    const logs: string[] = [];
    const { state } = fresh(["pnpm-lock.yaml"]);
    const { exec, calls } = fakeShell(state, ["pnpm install"]);
    const o = base(logs);
    let t = 1_000_000;
    const run = () => update({ ...o, exec, now: () => t });
    await run();
    t += 300_000;
    calls.length = 0;
    const early = await run();
    expect(calls.some((c) => c.startsWith("pnpm "))).toBe(false);
    expect(early.skipped).toMatch(/retry/);
    t += 300_000;
    await run();
    expect(logs.filter((l) => l.startsWith("skipped:") && /retry/.test(l))).toHaveLength(1);
    t += 3_600_000;
    calls.length = 0;
    await run();
    expect(calls).toContain("pnpm install --frozen-lockfile");
  });

  it("updater: a new commit is tried at once, even right after a failure", async () => {
    const { state } = fresh(["pnpm-lock.yaml"]);
    const { exec, calls } = fakeShell(state, ["pnpm install"]);
    const o = base();
    await update({ ...o, exec });
    state.remote = "ccc";
    calls.length = 0;
    await update({ ...o, exec });
    expect(calls).toContain("pnpm install --frozen-lockfile");
  });
});

describe("updater: the first run and a lost state", () => {
  it("updater: with no state file the first run says what it assumes, once", async () => {
    const logs: string[] = [];
    const { state } = fresh([]);
    state.remote = "aaa";
    const { exec } = fakeShell(state);
    const o = base(logs);
    await update({ ...o, exec });
    await update({ ...o, exec });
    expect(logs.filter((l) => l === "first run: treating aaa as already installed")).toHaveLength(1);
  });

  it("updater: a state file that cannot be read is said so, with what is assumed, once", async () => {
    const logs: string[] = [];
    const { state } = fresh([]);
    state.remote = "aaa";
    const { exec } = fakeShell(state);
    const o = base(logs);
    writeFileSync(path.join(o.dataDir, "updater-state.json"), "not json");
    await update({ ...o, exec });
    await update({ ...o, exec });
    expect(logs.filter((l) => /state file .*unreadable.*treating aaa as already installed/.test(l))).toHaveLength(1);
  });

  it("updater: the state file is written whole through a temp file, leaving nothing else behind", async () => {
    const { state } = fresh(["apps/brain/src/brain.ts"]);
    const { exec } = fakeShell(state);
    const o = base();
    await update({ ...o, exec });
    expect(readdirSync(o.dataDir)).toEqual(["updater-state.json"]);
    expect(JSON.parse(readFileSync(path.join(o.dataDir, "updater-state.json"), "utf8"))).toMatchObject({ applied: "bbb" });
  });

  it("updater: when the applied commit is ahead of a checkout that was reset, it fast-forwards instead of saying up to date", async () => {
    const logs: string[] = [];
    const { state } = fresh(["apps/brain/src/brain.ts"]);
    const { exec, calls } = fakeShell({ ...state, isAncestor: (a, b) => !(a === "bbb" && b === "aaa") });
    const o = base(logs);
    writeFileSync(path.join(o.dataDir, "updater-state.json"), JSON.stringify({ applied: "bbb" }));
    await update({ ...o, exec });
    expect(calls).toContain("git -C /r merge --ff-only --quiet bbb");
    expect(calls).toContain("git -C /r diff --name-only aaa bbb");
    expect(logs.some((l) => l.startsWith("up to date"))).toBe(false);
  });
});

describe("updater: it does not fill the log while it waits", () => {
  it("updater: skipping for local changes is logged once an hour, and a fetch failure the same", async () => {
    for (const cause of ["dirty", "fetch"] as const) {
      const logs: string[] = [];
      const { state } = fresh(["apps/brain/src/brain.ts"]);
      const { exec } = fakeShell(cause === "dirty" ? { ...state, dirty: " M a.ts" } : state, cause === "fetch" ? ["fetch"] : []);
      const o = base(logs);
      let t = 1_000_000;
      for (let i = 0; i < 4; i++) await update({ ...o, exec, now: () => (t += 300_000) });
      expect(logs.filter((l) => l.startsWith("skipped:")), cause).toHaveLength(1);
      t += 3_600_000;
      await update({ ...o, exec, now: () => t });
      expect(logs.filter((l) => l.startsWith("skipped:")), cause).toHaveLength(2);
    }
  });

  it("updater: a tree that stays dirty for more than a day notifies once", async () => {
    const { state } = fresh(["apps/brain/src/brain.ts"]);
    const { exec } = fakeShell({ ...state, dirty: " M a.ts" });
    const o = base();
    let t = 1_000_000;
    const run = () => update({ ...o, exec, now: () => t });
    const first = await run();
    t += 23 * 3_600_000;
    const early = await run();
    t += 2 * 3_600_000;
    const late = await run();
    t += 3_600_000;
    const after = await run();
    expect([first.notify, early.notify, after.notify]).toEqual([undefined, undefined, undefined]);
    expect(late.notify).toBe(true);
    expect(late.notification?.text).toContain("skipping for a day: local changes in the checkout");
  });
});

describe("updater: helper backups survive a restore that fails or a run that was killed", () => {
  const WA = "/r/helpers/whatsapp-send/.build/WhatsAppSendHelper.app";
  const changed = ["helpers/whatsapp-send/Sources/whatsapp-send-helper/main.swift"];
  const copyOf = (dataDir: string) => path.join(dataDir, "updater-backup", "whatsapp-send", "WhatsAppSendHelper.app");

  it("updater: when putting the old app back fails, its copy is kept and the log says where", async () => {
    const logs: string[] = [];
    const { state } = fresh(changed);
    const o = base(logs);
    const { exec } = fakeShell(state, ["helpers/whatsapp-send/build.sh", `ditto ${o.dataDir}`]);
    const spy: Exec = async (cmd, args, options) => {
      if (cmd === "ditto" && args[1]?.startsWith(o.dataDir)) mkdirSync(args[1], { recursive: true });
      return exec(cmd, args, options);
    };
    await update({ ...o, exec: spy });
    expect(existsSync(copyOf(o.dataDir))).toBe(true);
    expect(logs.some((l) => l.includes("could not restore") && l.includes(copyOf(o.dataDir)))).toBe(true);
  });

  it("updater: a copy left by a killed run is put back when the app is missing, before the new backup, and is cleared first", async () => {
    const logs: string[] = [];
    const { state } = fresh(changed);
    const o = base(logs);
    mkdirSync(copyOf(o.dataDir), { recursive: true });
    writeFileSync(path.join(path.dirname(copyOf(o.dataDir)), "stale.txt"), "x");
    const { exec, calls } = fakeShell(state, ["helpers/whatsapp-send/build.sh"]);
    let copyExistedAtBackup: boolean | undefined;
    const spy: Exec = async (cmd, args, options) => {
      if (cmd === "ditto" && args[0] === WA) copyExistedAtBackup = existsSync(args[1]!) || existsSync(path.join(path.dirname(args[1]!), "stale.txt"));
      return exec(cmd, args, options);
    };
    await update({ ...o, exec: spy });
    const restore = calls.indexOf(`ditto ${copyOf(o.dataDir)} ${WA}`);
    expect(restore).toBeGreaterThanOrEqual(0);
    expect(restore).toBeLessThan(calls.findIndex((c) => c.endsWith("build.sh")));
    expect(logs.some((l) => l.includes("left by an earlier run"))).toBe(true);
    expect(copyExistedAtBackup).toBe(false);
  });
});

describe("updater: the first run keeps its plan, the lock reads the real command, a failing fetch is told", () => {
  it("updater: the commit the first run plans from is saved before the pull, so a kill right after it loses nothing", async () => {
    const { state } = fresh(["apps/brain/src/brain.ts"]);
    const { exec } = fakeShell(state);
    const o = base();
    let atMerge: string | undefined;
    const spy: Exec = async (cmd, args, options) => {
      if (cmd === "git" && args[2] === "merge") atMerge = readFileSync(path.join(o.dataDir, "updater-state.json"), "utf8");
      return exec(cmd, args, options);
    };
    await update({ ...o, exec: spy });
    expect(JSON.parse(atMerge ?? "{}")).toMatchObject({ applied: "aaa" });
  });

  it("updater lock: a system process with updater in its name does not hold the lock, but an unreadable ps does", async () => {
    const mk = () => {
      const dir = mkdtempSync(path.join(tmpdir(), "lock-"));
      dirs.push(dir);
      writeFileSync(path.join(dir, "updater.lock"), "999");
      return dir;
    };
    const probe = (exec: Exec) => ({ isAlive: () => true, exec });
    for (const other of ["/usr/libexec/accessoryupdaterd", "spotlightknowledged.updater"]) {
      expect(await withLock(mk(), 222, probe(async () => other), async () => "ran"), other).toBe("ran");
    }
    expect(await withLock(mk(), 222, probe(async () => ""), async () => "ran").catch((e: Error) => e.message)).toMatch(/already running/);
    expect(await withLock(mk(), 222, probe(async () => { throw new Error("ps failed"); }), async () => "ran").catch((e: Error) => e.message)).toMatch(/already running/);
  });

  it("updater: a fetch that keeps failing for more than a day notifies once", async () => {
    const { state } = fresh([]);
    const { exec } = fakeShell(state, ["fetch"]);
    const o = base();
    let t = 1_000_000;
    const run = () => update({ ...o, exec, now: () => t });
    const first = await run();
    t += 25 * 3_600_000;
    const late = await run();
    t += 3_600_000;
    const after = await run();
    expect([first.notify, after.notify]).toEqual([undefined, undefined]);
    expect(late.notify).toBe(true);
    expect(late.notification?.text).toContain("has not been able to fetch for a day");
  });
});
