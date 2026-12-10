import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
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
      const out = renderPlist(await readFile(path.join(REPO_ROOT, agent.template), "utf8"), { REPO_PATH: "/Users/majed/Developer/majed-assistant", PNPM_PATH: "/opt/homebrew/bin/pnpm" });
      expect(out, agent.label).not.toMatch(/REPO_PATH|PNPM_PATH/);
      expect(out, agent.label).toContain(`<string>${agent.label}</string>`);
    }
  });

  it("autostart: a path with spaces or & is written as valid XML", () => {
    expect(renderPlist("<string>REPO_PATH</string><string>PNPM_PATH</string>", { REPO_PATH: "/Users/m/All repos & more", PNPM_PATH: "/p" })).toBe("<string>/Users/m/All repos &amp; more</string><string>/p</string>");
  });

  it("autostart: refuses a template whose placeholders it cannot fill", () => {
    expect(() => renderPlist("REPO_PATH", { REPO_PATH: "REPO_PATH", PNPM_PATH: "/p" })).toThrow(/placeholders left/);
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
    const missing = loginApps(REPO_ROOT).filter((a) => !existsSync(a.path));
    for (const app of missing) expect(problems.some((p) => p.startsWith(`${app.name} is not at`) && p.includes(app.fix))).toBe(true);
    expect(calls.filter((c) => c[0] === "osascript")).toHaveLength(loginApps(REPO_ROOT).length - missing.length);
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
    expect(calls.filter((c) => c[0] === "osascript")).toHaveLength(loginApps(REPO_ROOT).length);
    expect(calls.at(-1)).toContain("--uninstall");
  });

  it("autostart: the login item script adds the app once and quotes its path", () => {
    const s = addLoginItemScript("PushToTalk", '/Users/m/Dev "x"/PushToTalk.app');
    expect(s).toContain('if not (exists login item "PushToTalk")');
    expect(s).toContain('path:"/Users/m/Dev \\"x\\"/PushToTalk.app"');
  });
});
