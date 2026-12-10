/**
 * One command that makes the assistant start on its own when I log in to my Mac:
 *
 *   pnpm run autostart              installs everything
 *   pnpm run autostart --dry-run    shows what it would do, changes nothing
 *   pnpm run autostart --uninstall  removes it all again
 *
 * What starts at login:
 *  - the brain (launchd, restarted if it stops), which then loads the model unless QWEN_PRELOAD=no
 *  - the nightly notes re-index and the morning summary (launchd timers)
 *  - Ollama and the push-to-talk menu bar app (login items)
 *  - the three live conversation services, through packages/voice-live's own installer
 *
 * The plists in the repo keep their REPO_PATH and PNPM_PATH placeholders; this fills them in for this Mac,
 * checks each with plutil, and only then copies it to ~/Library/LaunchAgents. Re-running it is safe.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { REPO_ROOT } from "./config.js";

export type Run = (cmd: string, args: string[]) => Promise<{ stdout: string }>;

export const systemRun: Run = (cmd, args) =>
  new Promise((resolve, reject) =>
    execFile(cmd, args, { timeout: 120_000 }, (error, stdout, stderr) => (error ? reject(new Error(`${cmd} ${args.join(" ")}: ${stderr || error.message}`)) : resolve({ stdout }))),
  );

/** The launchd agents this installs, in start order: the brain first, since the timers call it. */
export const AGENTS = [
  { label: "com.majed.assistant.brain", template: "apps/brain/launchd/com.majed.assistant.brain.plist" },
  { label: "com.majed.assistant.memory-reindex", template: "packages/memory/launchd/com.majed.assistant.memory-reindex.plist" },
  { label: "com.majed.assistant.morning-summary", template: "packages/morning-summary/launchd/com.majed.assistant.morning-summary.plist" },
] as const;

/** Apps opened at login. Each is skipped, with a note, when it is not on this Mac. */
export function loginApps(repo: string): Array<{ name: string; path: string; fix: string }> {
  return [
    { name: "Ollama", path: "/Applications/Ollama.app", fix: "install Ollama from ollama.com, then run this again" },
    { name: "PushToTalk", path: path.join(repo, "packages/voice/helper/.build/PushToTalk.app"), fix: "build it with packages/voice/helper/build.sh, then run this again" },
  ];
}

const PLACEHOLDERS = ["REPO_PATH", "PNPM_PATH"] as const;
const xml = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Fills REPO_PATH and PNPM_PATH. A placeholder left over is an error, so a half-filled plist is never installed. */
export function renderPlist(template: string, values: Record<(typeof PLACEHOLDERS)[number], string>): string {
  let out = template;
  for (const name of PLACEHOLDERS) out = out.split(name).join(xml(values[name]));
  const left = PLACEHOLDERS.filter((name) => out.includes(name));
  if (left.length > 0) throw new Error(`placeholders left in the plist: ${left.join(", ")}`);
  return out;
}

const appleString = (text: string) => `"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

/** AppleScript that adds a login item once; running it again does nothing. */
export function addLoginItemScript(name: string, appPath: string): string {
  return `tell application "System Events" to if not (exists login item ${appleString(name)}) then make login item at end with properties {path:${appleString(appPath)}, hidden:true}`;
}

export function removeLoginItemScript(name: string): string {
  return `tell application "System Events" to if (exists login item ${appleString(name)}) then delete login item ${appleString(name)}`;
}

export interface AutostartOptions {
  repo: string;
  agentsDir: string;
  uid: number;
  pnpm: string;
  dryRun: boolean;
  uninstall: boolean;
  run: Run;
  log: (line: string) => void;
}

/** Does the work. Returns the problems it could not fix, so the command can exit non-zero. */
export async function autostart(o: AutostartOptions): Promise<string[]> {
  const problems: string[] = [];
  const step = async (what: string, cmd: string, args: string[], { mayFail = false } = {}) => {
    if (o.dryRun) return o.log(`would run: ${cmd} ${args.join(" ")}`);
    try {
      await o.run(cmd, args);
    } catch (error) {
      if (!mayFail) problems.push(`${what}: ${(error as Error).message.trim()}`);
    }
  };

  for (const agent of AGENTS) {
    const target = path.join(o.agentsDir, `${agent.label}.plist`);
    // Booting out first makes a re-install pick up changes; it fails harmlessly when nothing is loaded.
    await step(`stop ${agent.label}`, "launchctl", ["bootout", `gui/${o.uid}/${agent.label}`], { mayFail: true });
    if (o.uninstall) {
      if (o.dryRun) o.log(`would remove ${target}`);
      else await rm(target, { force: true });
      continue;
    }
    const plist = renderPlist(await readFile(path.join(o.repo, agent.template), "utf8"), { REPO_PATH: o.repo, PNPM_PATH: o.pnpm });
    if (o.dryRun) {
      o.log(`would install ${target}`);
    } else {
      await mkdir(o.agentsDir, { recursive: true });
      await mkdir(path.join(o.repo, "data"), { recursive: true });
      await writeFile(target, plist);
      await step(`check ${agent.label}`, "plutil", ["-lint", target]);
    }
    await step(`start ${agent.label}`, "launchctl", ["bootstrap", `gui/${o.uid}`, target]);
  }

  for (const app of loginApps(o.repo)) {
    if (o.uninstall) {
      await step(`remove login item ${app.name}`, "osascript", ["-e", removeLoginItemScript(app.name)], { mayFail: true });
      continue;
    }
    if (!existsSync(app.path)) {
      problems.push(`${app.name} is not at ${app.path}: ${app.fix}`);
      continue;
    }
    await step(`login item ${app.name}`, "osascript", ["-e", addLoginItemScript(app.name, app.path)]);
  }

  // The live conversation services have their own installer, which also fills in LiveKit's paths and keys.
  const live = ["--filter", "@assistant/voice-live", "run", "services:install", ...(o.dryRun ? ["--dry-run"] : []), ...(o.uninstall ? ["--uninstall"] : [])];
  if (o.dryRun) o.log(`would run: ${o.pnpm} ${live.join(" ")}`);
  else await step("live conversation services", o.pnpm, live);

  return problems;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const dryRun = process.argv.includes("--dry-run");
  const uninstall = process.argv.includes("--uninstall");
  const pnpm = (await systemRun("/usr/bin/which", ["pnpm"]).catch(() => ({ stdout: "" }))).stdout.trim();
  if (!pnpm) throw new Error("pnpm not found on PATH. Install it, then run this again.");
  const problems = await autostart({
    repo: REPO_ROOT,
    agentsDir: path.join(homedir(), "Library", "LaunchAgents"),
    uid: process.getuid?.() ?? 501,
    pnpm,
    dryRun,
    uninstall,
    run: systemRun,
    log: (line) => console.log(line),
  });
  for (const p of problems) console.log(`! ${p}`);
  console.log(
    problems.length
      ? `Finished with ${problems.length} problem${problems.length === 1 ? "" : "s"} above.`
      : dryRun
        ? "Dry run: nothing changed."
        : uninstall
          ? "Removed: nothing of the assistant starts at login now."
          : "Done. The assistant now starts when you log in. Check it with `pnpm run doctor`.",
  );
  if (problems.length) process.exitCode = 1;
}
