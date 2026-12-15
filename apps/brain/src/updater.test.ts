import { describe, expect, it } from "vitest";
import { planFor, update, type Exec } from "./updater.js";

/** A fake shell: git answers from `state`, every other command is recorded and succeeds unless listed in `fail`. */
function fakeShell(state: { branch?: string; dirty?: string; head: string; remote: string; changed: string[]; ancestor?: boolean }, fail: string[] = []) {
  const calls: string[] = [];
  const exec: Exec = async (cmd, args) => {
    const line = [cmd, ...args].join(" ");
    calls.push(line);
    if (cmd === "git") {
      const sub = args.slice(2);
      if (sub[0] === "rev-parse" && sub[1] === "--abbrev-ref") return `${state.branch ?? "main"}\n`;
      if (sub[0] === "status") return state.dirty ?? "";
      if (sub[0] === "fetch") return "";
      if (sub[0] === "rev-parse" && sub[1] === "HEAD") return `${state.head}\n`;
      if (sub[0] === "rev-parse" && sub[1] === "origin/main") return `${state.remote}\n`;
      if (sub[0] === "merge-base") {
        if (state.ancestor === false) throw new Error("not an ancestor");
        return "";
      }
      if (sub[0] === "diff") return state.changed.join("\n");
    }
    if (fail.some((f) => line.includes(f))) throw new Error(`${line} failed`);
    return "";
  };
  return { exec, calls };
}

const base = { repo: "/r", uid: 501, pnpm: "pnpm", log: () => {} };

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
    await update({ ...base, exec });
    expect(calls.at(-1)).toBe("pnpm run autostart");
  });

  it("updater: the prompt counts as a brain change", () => {
    expect(planFor(["prompts/system.md"]).restartBrain).toBe(true);
  });
});

describe("updater: a run", () => {
  it("updater: pulls fast-forward only, then rebuilds and reopens push-to-talk", async () => {
    const { exec, calls } = fakeShell({ head: "aaa", remote: "bbb", changed: ["packages/voice/helper/Sources/push-to-talk/Dictation.swift"] });
    const result = await update({ ...base, exec });
    expect(result).toMatchObject({ updated: true, problems: [] });
    expect(calls).toContain("git -C /r merge --ff-only --quiet bbb");
    expect(calls).toContain("/bin/sh /r/packages/voice/helper/build.sh");
    expect(calls).toContain("open /r/packages/voice/helper/.build/PushToTalk.app");
    expect(calls.some((c) => c.includes("kickstart"))).toBe(false);
  });

  it("updater: restarts the brain after a brain change", async () => {
    const { exec, calls } = fakeShell({ head: "aaa", remote: "bbb", changed: ["apps/brain/src/brain.ts"] });
    await update({ ...base, exec });
    expect(calls).toContain("launchctl kickstart -k gui/501/com.majed.assistant.brain");
  });

  it("updater: nothing new means nothing runs", async () => {
    const { exec, calls } = fakeShell({ head: "aaa", remote: "aaa", changed: [] });
    expect(await update({ ...base, exec })).toEqual({ updated: false, problems: [] });
    expect(calls.some((c) => c.includes("merge --ff-only"))).toBe(false);
  });

  it("safety: a checkout with local changes is never pulled", async () => {
    const { exec, calls } = fakeShell({ dirty: " M apps/brain/src/brain.ts", head: "aaa", remote: "bbb", changed: ["apps/brain/src/brain.ts"] });
    expect((await update({ ...base, exec })).skipped).toContain("local changes");
    expect(calls.some((c) => c.includes("fetch") || c.includes("merge"))).toBe(false);
  });

  it("safety: a checkout on another branch is never pulled", async () => {
    const { exec, calls } = fakeShell({ branch: "lane/x", head: "aaa", remote: "bbb", changed: [] });
    expect((await update({ ...base, exec })).skipped).toContain("lane/x");
    expect(calls.some((c) => c.includes("merge"))).toBe(false);
  });

  it("safety: local commits not on GitHub are never overwritten", async () => {
    const { exec, calls } = fakeShell({ head: "aaa", remote: "bbb", changed: [], ancestor: false });
    expect((await update({ ...base, exec })).skipped).toContain("not on GitHub");
    expect(calls.some((c) => c.includes("merge --ff-only"))).toBe(false);
  });

  it("updater: a failed push-to-talk build is reported and the old app is not closed", async () => {
    const { exec, calls } = fakeShell({ head: "aaa", remote: "bbb", changed: ["packages/voice/helper/build.sh"] }, ["packages/voice/helper/build.sh"]);
    const result = await update({ ...base, exec });
    expect(result.problems[0]).toContain("rebuild packages/voice/helper");
    expect(calls.some((c) => c.startsWith("pkill"))).toBe(false);
  });

  it("updater: a dry run changes nothing", async () => {
    const { exec, calls } = fakeShell({ head: "aaa", remote: "bbb", changed: ["apps/brain/src/brain.ts"] });
    await update({ ...base, exec, dryRun: true });
    expect(calls.some((c) => c.includes("merge --ff-only") || c.includes("kickstart"))).toBe(false);
  });
});

describe("updater: it never changes dependencies by itself", () => {
  const everything = ["pnpm-lock.yaml", "apps/brain/package.json", "apps/brain/launchd/com.majed.assistant.updater.plist", "packages/voice-live/src/worker.ts", "packages/voice/helper/build.sh"];

  it("safety: updater: the only pnpm commands a run makes are install --frozen-lockfile and run autostart", async () => {
    const { exec, calls } = fakeShell({ head: "aaa", remote: "bbb", changed: everything });
    await update({ ...base, exec });
    const pnpm = calls.filter((c) => c.startsWith("pnpm "));
    expect(pnpm).toEqual(["pnpm install --frozen-lockfile", "pnpm run autostart"]);
  });

  it("updater: every step that runs a program has a timeout, so none can wait forever", async () => {
    const seen: Array<{ line: string; timeoutMs: number | undefined }> = [];
    const { exec } = fakeShell({ head: "aaa", remote: "bbb", changed: everything });
    const spy: Exec = async (cmd, args, options) => {
      if (!(cmd === "git" && options?.timeoutMs === undefined)) seen.push({ line: [cmd, ...args].join(" "), timeoutMs: options?.timeoutMs });
      return exec(cmd, args, options);
    };
    await update({ ...base, exec: spy });
    expect(seen.length).toBeGreaterThan(3);
    for (const s of seen.filter((x) => !x.line.startsWith("pkill"))) expect(s.timeoutMs, s.line).toBeGreaterThan(0);
  });
});

