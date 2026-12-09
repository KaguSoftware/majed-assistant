/**
 * The launchd job that makes the summary happen: every ten minutes it asks the live brain whether today's summary
 * is due. This file installs it and checks it. Majed runs the install by hand, after merging:
 *
 *   pnpm --filter @assistant/morning-summary run job:install
 *   pnpm --filter @assistant/morning-summary run job:install --dry-run
 *   pnpm --filter @assistant/morning-summary run job:install --uninstall
 *
 * --dry-run fills in the plist, checks it with plutil and prints where it is and the launchctl commands,
 * without touching ~/Library/LaunchAgents.
 */
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { DoctorCheck, DoctorResult } from "@assistant/mcp-server";
import { launchdState, systemRun, type Run } from "@assistant/voice";

const PACKAGE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const TEMPLATE_DIR = join(PACKAGE_DIR, "launchd");
export const REPO_DIR = resolve(PACKAGE_DIR, "../..");
export const JOB_LABEL = "com.majed.assistant.morning-summary";
export const INSTALL_JOB = "run: pnpm --filter @assistant/morning-summary run job:install";

const xml = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** The plist runs the repo path inside a double-quoted shell string, so characters the shell would act on are refused. */
const UNSAFE_IN_SHELL = /["$`\\\n]/;

/** Fills REPO_PATH. The value is XML-escaped; a path the shell would misread, or a placeholder left over, is an error. */
export function renderPlist(template: string, repoPath: string): string {
  if (UNSAFE_IN_SHELL.test(repoPath)) throw new Error(`the repo path contains a character the job's shell command cannot take: ${repoPath}`);
  const out = template.split("REPO_PATH").join(xml(repoPath));
  if (out.includes("REPO_PATH")) throw new Error("placeholders left in the plist: REPO_PATH");
  return out;
}

/** Booting out first makes a re-install pick up changes. */
export function installCommands(uid: number, agentsDir: string): string[][] {
  return [
    ["launchctl", "bootout", `gui/${uid}/${JOB_LABEL}`],
    ["launchctl", "bootstrap", `gui/${uid}`, join(agentsDir, `${JOB_LABEL}.plist`)],
  ];
}

export interface InstallOptions {
  mode: "install" | "dry-run" | "uninstall";
  run?: Run;
  uid?: number;
  repoDir?: string;
  agentsDir?: string;
  /** Where --dry-run writes the filled-in plist. A new temp folder by default. */
  outDir?: string;
  log?: (line: string) => void;
}

export async function installJob(options: InstallOptions): Promise<{ written: string[]; commands: string[][] }> {
  const run = options.run ?? systemRun;
  const uid = options.uid ?? process.getuid?.() ?? 501;
  const repo = options.repoDir ?? REPO_DIR;
  const agentsDir = options.agentsDir ?? join(homedir(), "Library", "LaunchAgents");
  const log = options.log ?? ((line: string) => console.log(line));
  const commands: string[][] = [];
  const exec = async (args: string[], mayFail = false) => {
    commands.push(args);
    if (options.mode === "dry-run") return;
    try {
      await run(args[0]!, args.slice(1), { timeoutMs: 15_000 });
    } catch (error) {
      if (!mayFail) throw error;
    }
  };

  if (options.mode === "uninstall") {
    await exec(["launchctl", "bootout", `gui/${uid}/${JOB_LABEL}`], true);
    await rm(join(agentsDir, `${JOB_LABEL}.plist`), { force: true });
    log(`stopped and removed ${JOB_LABEL}`);
    return { written: [], commands };
  }

  const rendered = renderPlist(await readFile(join(TEMPLATE_DIR, `${JOB_LABEL}.plist`), "utf8"), repo);
  const staged = join(await mkdtemp(join(tmpdir(), "morning-summary-plist-")), `${JOB_LABEL}.plist`);
  await writeFile(staged, rendered);
  const outDir = options.mode === "dry-run" ? (options.outDir ?? (await mkdtemp(join(tmpdir(), "morning-summary-launchd-")))) : agentsDir;
  try {
    // A broken plist is caught here, before launchd sees it.
    await run("/usr/bin/plutil", ["-lint", staged], { timeoutMs: 5_000 });
    await mkdir(outDir, { recursive: true });
    // launchd opens the log file but does not make its folder.
    if (options.mode === "install") await mkdir(join(repo, "data"), { recursive: true });
    const target = join(outDir, `${JOB_LABEL}.plist`);
    await copyFile(staged, target);
    for (const [command, ...args] of installCommands(uid, agentsDir)) await exec([command!, ...args], args[0] === "bootout");
    if (options.mode === "dry-run") {
      log(`filled-in plist (nothing installed): ${target}`);
      log("an install would then run:");
      for (const args of commands) log(`  ${args.join(" ")}`);
    } else {
      log(`installed ${JOB_LABEL} in ${agentsDir}; check it with: pnpm run doctor`);
    }
    return { written: [target], commands };
  } finally {
    await rm(dirname(staged), { recursive: true, force: true });
  }
}

const warn = (detail: string, fix: string): DoctorResult => ({ status: "skip", detail: `WARNING: ${detail}`, fix });

/**
 * The doctor line for the job. Not installed is a warning that names the install command: without the job no
 * summary is ever sent. Installed, it is idle between ticks (a normal state), so "loaded" is what matters;
 * a last run that exited with an error is a failure.
 */
export function createJobCheck(deps: { run: Run; uid?: number }): DoctorCheck {
  const uid = deps.uid ?? process.getuid?.() ?? 501;
  return {
    name: "morning summary job",
    async run() {
      const state = await launchdState(deps.run, uid, JOB_LABEL);
      if (state === "unknown") return warn(`could not ask launchd about ${JOB_LABEL}`, `run: launchctl print gui/${uid}/${JOB_LABEL}`);
      if (!state.loaded) return warn("the launchd job is not installed, so no morning summary is ever sent", INSTALL_JOB);
      if (state.lastExitCode && state.lastExitCode !== "0") {
        return { status: "fail", detail: `the job's last run exited with ${state.lastExitCode}`, fix: `see data/morning-summary.log in the repo, then: launchctl kickstart -k gui/${uid}/${JOB_LABEL}` };
      }
      return { status: "ok", detail: "installed; asks the brain every ten minutes" };
    },
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const mode = argv.includes("--uninstall") ? "uninstall" : argv.includes("--dry-run") ? "dry-run" : "install";
  installJob({ mode }).catch((error: unknown) => {
    console.error(`job:install failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
