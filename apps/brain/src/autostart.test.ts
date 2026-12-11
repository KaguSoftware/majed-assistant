import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AGENTS, addLoginItemScript, autostart, loginApps, renderPlist, type Run } from "./autostart.js";
import { REPO_ROOT } from "./config.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

function recorder() {
  const calls: string[][] = [];
  const run: Run = async (cmd, args) => {
    calls.push([cmd, ...args]);
    return { stdout: "" };
  };
  return { calls, run };
}

async function agentsDir() {
  const d = await mkdtemp(path.join(tmpdir(), "agents-"));
  dirs.push(d);
  return d;
}

describe("autostart", () => {
  it("autostart: every repo plist fills in completely, with no placeholder left", async () => {
    for (const agent of AGENTS) {
      const out = renderPlist(await readFile(path.join(REPO_ROOT, agent.template), "utf8"), { REPO_PATH: "/Users/majed/Developer/majed-assistant", PNPM_PATH: "/opt/homebrew/bin/pnpm", PATH_VALUE: "/opt/homebrew/bin:/usr/bin:/bin" });
      expect(out, agent.label).not.toMatch(/REPO_PATH|PNPM_PATH|PATH_VALUE/);
      expect(out, agent.label).toContain(`<string>${agent.label}</string>`);
    }
  });

  it("autostart: a path with spaces or & is written as valid XML", () => {
    expect(renderPlist("<string>REPO_PATH</string><string>PNPM_PATH</string>", { REPO_PATH: "/Users/m/All repos & more", PNPM_PATH: "/p", PATH_VALUE: "/bin" })).toBe("<string>/Users/m/All repos &amp; more</string><string>/p</string>");
  });

  it("autostart: refuses a template whose placeholders it cannot fill", () => {
    expect(() => renderPlist("REPO_PATH", { REPO_PATH: "REPO_PATH", PNPM_PATH: "/p", PATH_VALUE: "/bin" })).toThrow(/placeholders left/);
  });

  it("autostart: installs the brain first, then the timers, each stopped, written, checked and started", async () => {
    const dir = await agentsDir();
    const { calls, run } = recorder();
    await autostart({ repo: REPO_ROOT, agentsDir: dir, uid: 501, pnpm: "/opt/homebrew/bin/pnpm", dryRun: false, uninstall: false, run, log: () => {} });
    const boots = calls.filter((c) => c[0] === "launchctl" && c[1] === "bootstrap").map((c) => path.basename(c[3]!));
    expect(boots).toEqual(AGENTS.map((a) => `${a.label}.plist`));
    for (const a of AGENTS) {
      expect(existsSync(path.join(dir, `${a.label}.plist`))).toBe(true);
      expect(calls).toContainEqual(["plutil", "-lint", path.join(dir, `${a.label}.plist`)]);
    }
    expect(calls.at(-1)).toEqual(["/opt/homebrew/bin/pnpm", "--filter", "@assistant/voice-live", "run", "services:install"]);
  });

  it("autostart: a missing app is reported with the fix, never added as a login item", async () => {
    const dir = await agentsDir();
    const { calls, run } = recorder();
    const problems = await autostart({ repo: REPO_ROOT, agentsDir: dir, uid: 501, pnpm: "pnpm", dryRun: false, uninstall: false, run, log: () => {} });
    const missing = loginApps(REPO_ROOT).filter((a) => !existsSync(a.path) && !a.startedBy.some((p) => existsSync(path.join(dir, p))));
    for (const app of missing) expect(problems.some((p) => p.startsWith(`${app.name} is not at`) && p.includes(app.fix))).toBe(true);
    expect(calls.filter((c) => c[0] === "osascript" && c[2]?.includes("make login item"))).toHaveLength(loginApps(REPO_ROOT).filter((a) => existsSync(a.path)).length);
  });

  it("autostart: the brain and notes re-index can find pnpm when it lives outside Homebrew, such as ~/.local/bin", async () => {
    const dir = await agentsDir();
    const { run } = recorder();
    await autostart({ repo: REPO_ROOT, agentsDir: dir, uid: 501, pnpm: "/Users/m/.local/bin/pnpm", node: "/Users/m/.nvm/bin/node", dryRun: false, uninstall: false, run, log: () => {}, wait: async () => {} });
    for (const label of ["com.majed.assistant.brain", "com.majed.assistant.memory-reindex"]) {
      const plist = await readFile(path.join(dir, `${label}.plist`), "utf8");
      const value = plist.match(/<key>PATH<\/key>\s*<string>([^<]*)<\/string>/)?.[1] ?? "";
      expect(value.split(":"), label).toEqual(expect.arrayContaining(["/Users/m/.local/bin", "/Users/m/.nvm/bin", "/usr/bin", "/bin"]));
    }
  });

  it("autostart: a bootstrap that fails while launchd is still stopping the old copy is tried again", async () => {
    const dir = await agentsDir();
    const calls: string[][] = [];
    let brainTries = 0;
    const run: Run = async (cmd, args) => {
      calls.push([cmd, ...args]);
      if (cmd === "launchctl" && args[0] === "bootstrap" && args[2]!.endsWith("com.majed.assistant.brain.plist") && ++brainTries < 3) {
        throw new Error("Bootstrap failed: 5: Input/output error");
      }
      return { stdout: "" };
    };
    const problems = await autostart({ repo: REPO_ROOT, agentsDir: dir, uid: 501, pnpm: "pnpm", dryRun: false, uninstall: false, run, log: () => {}, wait: async () => {} });
    expect(brainTries).toBe(3);
    expect(problems.filter((p) => p.includes("com.majed.assistant.brain"))).toEqual([]);
  });

  it("autostart: a bootstrap that keeps failing is reported once, after a few tries", async () => {
    const dir = await agentsDir();
    let tries = 0;
    const run: Run = async (cmd, args) => {
      if (cmd === "launchctl" && args[0] === "bootstrap" && args[2]!.endsWith("com.majed.assistant.brain.plist")) {
        tries++;
        throw new Error("Bootstrap failed: 5: Input/output error");
      }
      return { stdout: "" };
    };
    const problems = await autostart({ repo: REPO_ROOT, agentsDir: dir, uid: 501, pnpm: "pnpm", dryRun: false, uninstall: false, run, log: () => {}, wait: async () => {} });
    expect(tries).toBe(5);
    expect(problems.filter((p) => p.startsWith("start com.majed.assistant.brain"))).toHaveLength(1);
  });

  it("autostart: Ollama started by Homebrew services is not reported as missing", async () => {
    const dir = await agentsDir();
    await writeFile(path.join(dir, "sh.brew.ollama.plist"), "<plist/>");
    const { run } = recorder();
    const problems = await autostart({ repo: REPO_ROOT, agentsDir: dir, uid: 501, pnpm: "pnpm", dryRun: false, uninstall: false, run, log: () => {}, wait: async () => {} });
    expect(problems.filter((p) => p.startsWith("Ollama"))).toEqual([]);
  });

  it("autostart: a dry run changes nothing and runs nothing", async () => {
    const dir = await agentsDir();
    const { calls, run } = recorder();
    const lines: string[] = [];
    await autostart({ repo: REPO_ROOT, agentsDir: dir, uid: 501, pnpm: "pnpm", dryRun: true, uninstall: false, run, log: (l) => lines.push(l) });
    expect(calls).toEqual([]);
    for (const a of AGENTS) expect(existsSync(path.join(dir, `${a.label}.plist`))).toBe(false);
    expect(lines.some((l) => l.includes("services:install --dry-run"))).toBe(true);
  });

  it("autostart: uninstall stops and removes every agent and login item", async () => {
    const dir = await agentsDir();
    const { calls, run } = recorder();
    await autostart({ repo: REPO_ROOT, agentsDir: dir, uid: 501, pnpm: "pnpm", dryRun: false, uninstall: true, run, log: () => {} });
    for (const a of AGENTS) expect(calls).toContainEqual(["launchctl", "bootout", `gui/501/${a.label}`]);
    expect(calls.filter((c) => c[0] === "launchctl" && c[1] === "bootstrap")).toEqual([]);
    // Every login item, plus the old PushToTalk one.
    expect(calls.filter((c) => c[0] === "osascript")).toHaveLength(loginApps(REPO_ROOT).length + 1);
    expect(calls.at(-1)).toContain("--uninstall");
  });

  it("autostart: run by the updater, it never unloads the updater itself", async () => {
    const dir = await agentsDir();
    const { calls, run } = recorder();
    await autostart({ repo: REPO_ROOT, agentsDir: dir, uid: 501, pnpm: "pnpm", dryRun: false, uninstall: false, fromUpdater: true, run, log: () => {} });
    expect(calls.some((c) => c.join(" ").includes("com.majed.assistant.updater"))).toBe(false);
    expect(calls).toContainEqual(["launchctl", "bootout", "gui/501/com.majed.assistant.brain"]);
  });

  it("autostart: Push to Talk starts from a launchd agent, not a login item that needs System Events", async () => {
    expect(AGENTS.map((a) => a.label)).toContain("com.majed.assistant.push-to-talk");
    expect(loginApps(REPO_ROOT).map((a) => a.name)).not.toContain("PushToTalk");
    const plist = renderPlist(await readFile(path.join(REPO_ROOT, "packages/voice/launchd/com.majed.assistant.push-to-talk.plist"), "utf8"), { REPO_PATH: "/r", PNPM_PATH: "pnpm", PATH_VALUE: "/bin" });
    expect(plist).toContain("<string>/r/packages/voice/helper/.build/PushToTalk.app</string>");
  });

  it("autostart: the login item script adds the app once and quotes its path", () => {
    const s = addLoginItemScript("PushToTalk", '/Users/m/Dev "x"/PushToTalk.app');
    expect(s).toContain('if not (exists login item "PushToTalk")');
    expect(s).toContain('path:"/Users/m/Dev \\"x\\"/PushToTalk.app"');
  });
});
