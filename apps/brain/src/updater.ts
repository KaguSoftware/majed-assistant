/**
 * Keeps the assistant on this Mac up to date by itself (11 Dec, my call): no more "pull, rebuild, restart" steps.
 *
 * launchd runs it at login and every 5 minutes (com.majed.assistant.updater, installed by `pnpm run autostart`).
 * Each run:
 *   1. fetches main and, only when the checkout is on main with no local changes, fast-forwards to it;
 *   2. from the files that changed, does only what they need: `pnpm install` for a new lockfile, a rebuild of
 *      each Swift helper whose folder changed (push-to-talk is then opened again), and a restart of the brain and
 *      the live conversation services;
 *   3. writes one line per step to data/updater.log and shows a macOS notification with the outcome.
 *
 * It never merges, rebases, resets or discards anything: a checkout with local changes or on another branch is
 * left alone and the notification says why. `pnpm --filter brain run update --dry-run` shows what it would do.
 */
import { execFile } from "node:child_process";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { REPO_ROOT } from "./config.js";
import { loadEnvFile } from "./env.js";

export type Exec = (cmd: string, args: string[], options?: { cwd?: string; timeoutMs?: number }) => Promise<string>;

export interface Plan {
  install: boolean;
  /** build.sh folders, relative to the repo. */
  rebuild: string[];
  restartBrain: boolean;
  restartLive: boolean;
  reopenPushToTalk: boolean;
  /** A launchd plist or the installer changed: `pnpm run autostart` again, so new or changed agents are loaded. */
  reinstallAgents: boolean;
}

/** The Swift helpers: their folder, and the build script inside it. */
export const HELPERS = ["packages/voice/helper", "helpers/whatsapp-send", "helpers/eventkit"] as const;
const PUSH_TO_TALK = "packages/voice/helper";
export const BRAIN_LABEL = "com.majed.assistant.brain";
export const LIVE_LABELS = ["com.majed.assistant.livekit", "com.majed.assistant.voice-live-worker", "com.majed.assistant.voice-live-page"] as const;

/** What the changed files need. Docs, tests and evals alone need nothing; the prompt (prompts/*.md) restarts the brain. */
export function planFor(changed: readonly string[]): Plan {
  const code = changed.filter((f) => (!/\.md$/.test(f) || f.startsWith("prompts/")) && !/(^|\/)(docs|evals)\//.test(f) && !/\.test\.ts$/.test(f));
  const rebuild = HELPERS.filter((dir) => code.some((f) => f.startsWith(`${dir}/`) && !f.startsWith(`${dir}/.build/`)));
  const install = changed.some((f) => f === "pnpm-lock.yaml" || /(^|\/)package\.json$/.test(f));
  const runsInBrain = code.some((f) => /^(apps\/brain|packages|prompts)\//.test(f) && !HELPERS.some((dir) => f.startsWith(`${dir}/`)) && !f.startsWith("packages/voice-live/"));
  const runsInLive = code.some((f) => f.startsWith("packages/voice-live/"));
  return {
    install,
    rebuild: [...rebuild],
    // The brain also starts the WhatsApp and EventKit helpers, so a rebuild of either restarts it too.
    restartBrain: install || runsInBrain || rebuild.some((dir) => dir !== PUSH_TO_TALK),
    restartLive: install || runsInLive,
    reopenPushToTalk: rebuild.includes(PUSH_TO_TALK),
    reinstallAgents: changed.some((f) => /\/launchd\/[^/]+\.plist$/.test(f) || f === "apps/brain/src/autostart.ts"),
  };
}

export interface UpdateOptions {
  repo: string;
  uid: number;
  pnpm: string;
  exec: Exec;
  log: (line: string) => void;
  dryRun?: boolean;
  /** For the notification; off in tests. */
  notify?: (title: string, text: string) => Promise<void>;
}

export interface UpdateResult {
  updated: boolean;
  from?: string;
  to?: string;
  problems: string[];
  skipped?: string;
}

export async function update(o: UpdateOptions): Promise<UpdateResult> {
  const git = (...args: string[]) => o.exec("git", ["-C", o.repo, ...args]).then((s) => s.trim());
  const branch = await git("rev-parse", "--abbrev-ref", "HEAD");
  if (branch !== "main") return { updated: false, problems: [], skipped: `the checkout is on ${branch}, not main` };
  // Untracked files are fine (data/, .env.local are ignored anyway); changes to tracked files are not.
  if ((await git("status", "--porcelain", "--untracked-files=no")) !== "") {
    return { updated: false, problems: [], skipped: "the checkout has local changes, so nothing was pulled" };
  }
  await git("fetch", "--quiet", "origin", "main");
  const from = await git("rev-parse", "HEAD");
  const to = await git("rev-parse", "origin/main");
  if (from === to) return { updated: false, problems: [] };
  if ((await o.exec("git", ["-C", o.repo, "merge-base", "--is-ancestor", from, to]).then(() => true, () => false)) === false) {
    return { updated: false, problems: [], skipped: "main here has commits that are not on GitHub, so nothing was pulled" };
  }
  const changed = (await git("diff", "--name-only", from, to)).split("\n").filter(Boolean);
  const plan = planFor(changed);
  o.log(`${from.slice(0, 7)} -> ${to.slice(0, 7)}: ${changed.length} files; plan ${JSON.stringify(plan)}`);
  if (o.dryRun) return { updated: false, from, to, problems: [], skipped: "dry run" };

  const problems: string[] = [];
  const step = async (what: string, cmd: string, args: string[], cwd = o.repo, timeoutMs = 600_000) => {
    try {
      await o.exec(cmd, args, { cwd, timeoutMs });
      o.log(`ok   ${what}`);
      return true;
    } catch (error) {
      const message = (error as Error).message.trim().split("\n").slice(-3).join(" ");
      o.log(`FAIL ${what}: ${message}`);
      problems.push(`${what}: ${message}`);
      return false;
    }
  };

  await step("pull", "git", ["-C", o.repo, "merge", "--ff-only", "--quiet", to]);
  if (problems.length) return { updated: false, from, to, problems };
  if (plan.install) await step("pnpm install", o.pnpm, ["install", "--frozen-lockfile"]);
  for (const dir of plan.rebuild) await step(`rebuild ${dir}`, "/bin/sh", [path.join(o.repo, dir, "build.sh")], path.join(o.repo, dir), 900_000);
  // Reinstalling restarts every agent, the updater itself included, so it goes last of the restarts below.
  if (plan.restartBrain) await step("restart the brain", "launchctl", ["kickstart", "-k", `gui/${o.uid}/${BRAIN_LABEL}`]);
  if (plan.restartLive) for (const label of LIVE_LABELS) await step(`restart ${label}`, "launchctl", ["kickstart", "-k", `gui/${o.uid}/${label}`]);
  if (plan.reopenPushToTalk && !problems.some((p) => p.startsWith(`rebuild ${PUSH_TO_TALK}`))) {
    // Quit the old build (it may not be running) and open the new one.
    await o.exec("pkill", ["-x", "push-to-talk"]).catch(() => "");
    await step("open Push to Talk", "open", [path.join(o.repo, PUSH_TO_TALK, ".build/PushToTalk.app")]);
  }
  // Last: it reloads every agent except this updater.
  // ASSISTANT_UPDATER_RUN keeps autostart from unloading this updater mid-run.
  if (plan.reinstallAgents) {
    process.env["ASSISTANT_UPDATER_RUN"] = "1";
    await step("reinstall the launchd agents", o.pnpm, ["run", "autostart"]);
  }
  return { updated: true, from, to, problems };
}

const realExec: Exec = (cmd, args, options = {}) =>
  new Promise((resolve, reject) =>
    execFile(cmd, args, { cwd: options.cwd, timeout: options.timeoutMs ?? 120_000, maxBuffer: 16 * 1024 * 1024, env: process.env }, (error, stdout, stderr) =>
      error ? reject(new Error(`${cmd} ${args.join(" ")}: ${stderr || error.message}`)) : resolve(stdout),
    ),
  );

/** A short notification in the corner of the screen. The text is ours, never from a commit or a file. */
async function notify(title: string, text: string): Promise<void> {
  const quote = (s: string) => `"${s.replace(/["\\]/g, "")}"`;
  await realExec("osascript", ["-e", `display notification ${quote(text)} with title ${quote(title)}`]).catch(() => "");
}

if (import.meta.url === `file://${process.argv[1]}`) {
  loadEnvFile();
  const dryRun = process.argv.includes("--dry-run");
  const logFile = path.join(REPO_ROOT, "data", "updater.log");
  await mkdir(path.dirname(logFile), { recursive: true });
  // launchd sends stdout to data/updater.log.
  const log = (line: string) => console.log(`${new Date().toISOString()} ${line}`);
  const pnpm = (await realExec("/usr/bin/which", ["pnpm"]).catch(() => "")).trim() || "pnpm";
  try {
    const result = await update({ repo: REPO_ROOT, uid: process.getuid?.() ?? 501, pnpm, exec: realExec, log, dryRun });
    if (result.skipped && result.skipped !== "dry run") log(`skipped: ${result.skipped}`);
    if (result.updated && result.problems.length === 0) await notify("Assistant updated", "The latest version is running.");
    else if (result.problems.length) await notify("Assistant update had a problem", `${result.problems.length} step(s) failed. See data/updater.log.`);
    if (result.problems.length) process.exitCode = 1;
  } catch (error) {
    log(`FAIL ${(error as Error).message}`);
    process.exitCode = 1;
  }
}
