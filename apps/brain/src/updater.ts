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
 * A step that fails stops the run before anything is restarted, and the commit counts as applied only when every
 * step passed (data/updater-state.json), so the next run retries what failed even with no new commit. A failure is
 * notified once per commit and step. Only one run at a time (data/updater.lock).
 *
 * It never merges, rebases, resets or discards anything: a checkout with local changes or on another branch is
 * left alone and the notification says why. `pnpm --filter brain run update --dry-run` shows what it would do.
 */
import { execFile } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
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

/** What a call gets when it passes no timeout of its own (git, pkill): nothing may wait forever. */
export const DEFAULT_TIMEOUT_MS = 120_000;
const QUICK_TIMEOUT_MS = 60_000;
export const execTimeout = (options: { timeoutMs?: number }) => options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

const UPDATER_PLIST = "apps/brain/launchd/com.majed.assistant.updater.plist";
const UP_TO_DATE_EVERY_MS = 3_600_000;

/** What the updater remembers between runs. Anything that does not match counts as nothing remembered. */
const StateSchema = z.object({
  /** The last commit whose steps all passed. */
  applied: z.string().min(1).optional(),
  /** `<commit> <step>` of the failure already notified. */
  notified: z.string().optional(),
  upToDate: z.object({ sha: z.string(), at: z.number() }).optional(),
});
type State = z.infer<typeof StateSchema>;
const STATE_FILE = "updater-state.json";

async function loadState(dataDir: string): Promise<State> {
  try {
    return StateSchema.parse(JSON.parse(await readFile(path.join(dataDir, STATE_FILE), "utf8")));
  } catch {
    return {};
  }
}
const saveState = (dataDir: string, state: State) => mkdir(dataDir, { recursive: true }).then(() => writeFile(path.join(dataDir, STATE_FILE), JSON.stringify(state)));

/** Runs `fn` only when no other run is alive: data/updater.lock holds the pid, and a dead pid's lock is stale. */
export async function withLock<T>(dataDir: string, pid: number, isAlive: (pid: number) => boolean, fn: () => Promise<T>): Promise<T> {
  const file = path.join(dataDir, "updater.lock");
  await mkdir(dataDir, { recursive: true });
  const holder = Number.parseInt(await readFile(file, "utf8").catch(() => ""), 10);
  if (Number.isInteger(holder) && holder !== pid && isAlive(holder)) throw new Error(`the updater is already running (pid ${holder})`);
  await writeFile(file, String(pid));
  try {
    return await fn();
  } finally {
    await rm(file, { force: true });
  }
}

export interface UpdateOptions {
  repo: string;
  uid: number;
  pnpm: string;
  exec: Exec;
  log: (line: string) => void;
  /** Where updater-state.json lives (the brain's data folder). */
  dataDir: string;
  /** The clock, for the hourly "up to date" line. */
  now?: () => number;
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
  /** A failure that has not been notified for this commit and step yet. */
  notify?: boolean;
}

export async function update(o: UpdateOptions): Promise<UpdateResult> {
  const git = (...args: string[]) => o.exec("git", ["-C", o.repo, ...args], { timeoutMs: QUICK_TIMEOUT_MS }).then((s) => s.trim());
  const isAncestor = (a: string, b: string) => o.exec("git", ["-C", o.repo, "merge-base", "--is-ancestor", a, b], { timeoutMs: QUICK_TIMEOUT_MS }).then(() => true, () => false);
  const now = (o.now ?? Date.now)();
  const branch = await git("rev-parse", "--abbrev-ref", "HEAD");
  if (branch !== "main") return { updated: false, problems: [], skipped: `the checkout is on ${branch}, not main` };
  // Untracked files are fine (data/, .env.local are ignored anyway); changes to tracked files are not.
  if ((await git("status", "--porcelain", "--untracked-files=no")) !== "") {
    return { updated: false, problems: [], skipped: "the checkout has local changes, so nothing was pulled" };
  }
  await git("fetch", "--quiet", "origin", "main");
  const from = await git("rev-parse", "HEAD");
  const to = await git("rev-parse", "origin/main");
  if (from !== to && !(await isAncestor(from, to))) {
    return { updated: false, problems: [], skipped: "main here has commits that are not on GitHub, so nothing was pulled" };
  }
  const state = await loadState(o.dataDir);
  // What the steps are planned from: the last fully applied commit, else the commit before this fast-forward.
  const applied = state.applied && (await isAncestor(state.applied, to)) ? state.applied : undefined;
  const since = applied ?? from;
  if (since === to) {
    const quiet = state.upToDate?.sha === to && now - state.upToDate.at < UP_TO_DATE_EVERY_MS;
    if (o.dryRun) o.log(`up to date at ${to.slice(0, 7)}`);
    else if (!quiet) {
      o.log(`up to date at ${to.slice(0, 7)}`);
      await saveState(o.dataDir, { ...state, applied: to, upToDate: { sha: to, at: now } });
    } else if (state.applied !== to) await saveState(o.dataDir, { ...state, applied: to });
    return { updated: false, problems: [] };
  }
  const changed = (await git("diff", "--name-only", since, to)).split("\n").filter(Boolean);
  const plan = planFor(changed);
  o.log(`${since.slice(0, 7)} -> ${to.slice(0, 7)}: ${changed.length} files; plan ${JSON.stringify(plan)}`);
  if (o.dryRun) return { updated: false, from, to, problems: [], skipped: "dry run" };

  const problems: string[] = [];
  let failedStep = "";
  /** Runs one step. After the first failure nothing else runs, so nothing is restarted onto a half-done update. */
  const step = async (what: string, cmd: string, args: string[], cwd = o.repo, timeoutMs = 600_000) => {
    if (problems.length) return false;
    try {
      await o.exec(cmd, args, { cwd, timeoutMs });
      o.log(`ok   ${what}`);
      return true;
    } catch (error) {
      const message = (error as Error).message.trim().split("\n").slice(-3).join(" ");
      o.log(`FAIL ${what}: ${message}`);
      problems.push(`${what}: ${message}`);
      failedStep = what;
      return false;
    }
  };

  if (from !== to) await step("pull", "git", ["-C", o.repo, "merge", "--ff-only", "--quiet", to]);
  if (plan.install) await step("pnpm install", o.pnpm, ["install", "--frozen-lockfile"]);
  for (const dir of plan.rebuild) await step(`rebuild ${dir}`, "/bin/sh", [path.join(o.repo, dir, "build.sh")], path.join(o.repo, dir), 900_000);
  if (plan.restartBrain) await step("restart the brain", "launchctl", ["kickstart", "-k", `gui/${o.uid}/${BRAIN_LABEL}`]);
  if (plan.restartLive) for (const label of LIVE_LABELS) await step(`restart ${label}`, "launchctl", ["kickstart", "-k", `gui/${o.uid}/${label}`]);
  if (plan.reopenPushToTalk && problems.length === 0) {
    // Quit the old build (it may not be running) and open the new one.
    await o.exec("pkill", ["-x", "push-to-talk"], { timeoutMs: QUICK_TIMEOUT_MS }).catch(() => "");
    await step("open Push to Talk", "open", [path.join(o.repo, PUSH_TO_TALK, ".build/PushToTalk.app")], o.repo, QUICK_TIMEOUT_MS);
  }
  // Last: it reloads every agent except this updater.
  // ASSISTANT_UPDATER_RUN keeps autostart from unloading this updater mid-run.
  if (plan.reinstallAgents) {
    process.env["ASSISTANT_UPDATER_RUN"] = "1";
    await step("reinstall the launchd agents", o.pnpm, ["run", "autostart"]);
  }

  if (problems.length) {
    const key = `${to} ${failedStep}`;
    const first = state.notified !== key;
    // Remember where the retry starts from: the fast-forward may already have moved HEAD, so "before it" is lost otherwise.
    await saveState(o.dataDir, { ...state, applied: since, notified: key });
    return { updated: false, from, to, problems, ...(first ? { notify: true } : {}) };
  }
  // Every step passed: this commit counts as applied.
  const { notified: _done, ...rest } = state;
  await saveState(o.dataDir, { ...rest, applied: to });
  if (changed.includes(UPDATER_PLIST)) o.log("the updater's own agent changed: run pnpm run autostart (it is not reloaded while it runs)");
  return { updated: true, from, to, problems };
}

const realExec: Exec = (cmd, args, options = {}) =>
  new Promise((resolve, reject) =>
    execFile(cmd, args, { cwd: options.cwd, timeout: execTimeout(options), maxBuffer: 16 * 1024 * 1024, env: process.env }, (error, stdout, stderr) =>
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
  const dataDir = path.join(REPO_ROOT, "data");
  const isAlive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "EPERM";
    }
  };
  try {
    const result = await withLock(dataDir, process.pid, isAlive, () => update({ repo: REPO_ROOT, uid: process.getuid?.() ?? 501, pnpm, exec: realExec, log, dryRun, dataDir }));
    if (result.skipped && result.skipped !== "dry run") log(`skipped: ${result.skipped}`);
    if (result.updated && result.problems.length === 0) await notify("Assistant updated", "The latest version is running.");
    else if (result.notify) await notify("Assistant update had a problem", `${result.problems.length} step(s) failed. See data/updater.log.`);
    if (result.problems.length) process.exitCode = 1;
  } catch (error) {
    log(`FAIL ${(error as Error).message}`);
    process.exitCode = 1;
  }
}
