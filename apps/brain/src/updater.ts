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
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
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
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const LOCK_STALE_MS = 2 * HOUR_MS;
/** The app each helper's build.sh makes inside its .build folder. */
const HELPER_APPS: Record<string, string> = { "packages/voice/helper": "PushToTalk.app", "helpers/whatsapp-send": "WhatsAppSendHelper.app", "helpers/eventkit": "EventKitHelper.app" };

/** What the updater remembers between runs. Anything that does not match counts as nothing remembered. */
const StateSchema = z.object({
  /** The last commit whose steps all passed. */
  applied: z.string().min(1).optional(),
  /** `<commit> <step>` of the failure already notified. */
  notified: z.string().optional(),
  /** The last failure, so the same commit is not retried more than once an hour. A new commit resets it. */
  failed: z.object({ sha: z.string(), step: z.string(), at: z.number() }).optional(),
  /** The last line written for a waiting reason, so it is repeated at most once an hour. */
  quiet: z.object({ text: z.string(), at: z.number() }).optional(),
  dirtySince: z.number().optional(),
  dirtyNotified: z.boolean().optional(),
  fetchFailingSince: z.number().optional(),
  fetchNotified: z.boolean().optional(),
});
type State = z.infer<typeof StateSchema>;
type Patch = { [K in keyof State]?: State[K] | undefined };
const STATE_FILE = "updater-state.json";

async function loadState(dataDir: string): Promise<{ state: State; status: "ok" | "missing" | "invalid" }> {
  let text: string;
  try {
    text = await readFile(path.join(dataDir, STATE_FILE), "utf8");
  } catch (error) {
    return { state: {}, status: (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "invalid" };
  }
  try {
    return { state: StateSchema.parse(JSON.parse(text)), status: "ok" };
  } catch {
    return { state: {}, status: "invalid" };
  }
}
/** Written to a temp file in the same folder and renamed, so a crash never leaves half a file. */
async function saveState(dataDir: string, state: State): Promise<void> {
  await mkdir(dataDir, { recursive: true });
  const file = path.join(dataDir, STATE_FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(state));
  await rename(tmp, file);
}

export class LockedError extends Error {}
export interface LockProbe {
  isAlive: (pid: number) => boolean;
  exec: Exec;
}

/** A lock is stale when its pid is gone, is not an updater run any more, or the file is more than two hours old. */
async function lockIsStale(file: string, pid: number, probe: LockProbe): Promise<boolean> {
  const info = await stat(file).catch(() => undefined);
  if (!info) return true;
  if (Date.now() - info.mtimeMs > LOCK_STALE_MS) return true;
  const holder = Number.parseInt(await readFile(file, "utf8").catch(() => ""), 10);
  // Empty or not a number: another start is writing it right now.
  if (!Number.isInteger(holder)) return false;
  if (holder === pid || !probe.isAlive(holder)) return true;
  const command = (await probe.exec("ps", ["-o", "command=", "-p", String(holder)], { timeoutMs: QUICK_TIMEOUT_MS }).catch(() => "")).trim();
  // ps failed or said nothing: that alone proves nothing, so the pid-alive and age rules decide.
  if (command === "") return false;
  // The real run is `tsx src/updater.ts`; system processes such as accessoryupdaterd only have "updater" in a name.
  return !/src\/updater\.ts/.test(command);
}

/** Runs `fn` only when no other run holds data/updater.lock. The lock is created exclusively, so two starts cannot both win. */
export async function withLock<T>(dataDir: string, pid: number, probe: LockProbe, fn: () => Promise<T>): Promise<T> {
  const file = path.join(dataDir, "updater.lock");
  await mkdir(dataDir, { recursive: true });
  const take = () =>
    writeFile(file, String(pid), { flag: "wx" }).then(
      () => true,
      (error: NodeJS.ErrnoException) => {
        if (error.code === "EEXIST") return false;
        throw error;
      },
    );
  if (!(await take())) {
    if (!(await lockIsStale(file, pid, probe))) throw new LockedError("the updater is already running");
    await rm(file, { force: true });
    if (!(await take())) throw new LockedError("the updater is already running");
  }
  try {
    return await fn();
  } finally {
    await rm(file, { force: true });
  }
}

/** One run, alone: a second start logs one line and ends quietly; a dry run only reads, so it takes no lock. */
export async function updateLocked(o: UpdateOptions, lock: { pid: number; isAlive: (pid: number) => boolean; exec?: Exec }): Promise<UpdateResult> {
  if (o.dryRun) return update(o);
  try {
    return await withLock(o.dataDir, lock.pid, { isAlive: lock.isAlive, exec: lock.exec ?? o.exec }, () => update(o));
  } catch (error) {
    if (!(error instanceof LockedError)) throw error;
    o.log(`${error.message}; nothing to do this time`);
    return { updated: false, problems: [], skipped: error.message };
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
  /** The clock, for the hourly lines and the back-off. */
  now?: () => number;
  dryRun?: boolean;
}

export interface UpdateResult {
  updated: boolean;
  from?: string;
  to?: string;
  problems: string[];
  skipped?: string;
  /** Show `notification` once: a failure not yet notified for this commit and step, a long skip, a changed updater plist. */
  notify?: boolean;
  notification?: { title: string; text: string };
}

export async function update(o: UpdateOptions): Promise<UpdateResult> {
  const git = (...args: string[]) => o.exec("git", ["-C", o.repo, ...args], { timeoutMs: QUICK_TIMEOUT_MS }).then((s) => s.trim());
  const isAncestor = (a: string, b: string) => o.exec("git", ["-C", o.repo, "merge-base", "--is-ancestor", a, b], { timeoutMs: QUICK_TIMEOUT_MS }).then(() => true, () => false);
  const now = (o.now ?? Date.now)();
  const loaded = await loadState(o.dataDir);
  let state = loaded.state;
  const save = async (patch: Patch) => {
    state = { ...state, ...patch } as State;
    if (!o.dryRun) await saveState(o.dataDir, state);
  };
  /** A line that is repeated while nothing changes is written at most once an hour. */
  const say = async (text: string) => {
    if (!o.dryRun && state.quiet?.text === text && now - state.quiet.at < HOUR_MS) return;
    o.log(text);
    await save({ quiet: { text, at: now } });
  };
  const skip = async (reason: string): Promise<UpdateResult> => {
    await say(`skipped: ${reason}`);
    return { updated: false, problems: [], skipped: reason };
  };

  const branch = await git("rev-parse", "--abbrev-ref", "HEAD");
  if (branch !== "main") return skip(`the checkout is on ${branch}, not main`);
  // Untracked files are fine (data/, .env.local are ignored anyway); changes to tracked files are not.
  if ((await git("status", "--porcelain", "--untracked-files=no")) !== "") {
    const since = state.dirtySince ?? now;
    if (state.dirtySince === undefined) await save({ dirtySince: since });
    const result = await skip("the checkout has local changes, so nothing was pulled");
    if (now - since > DAY_MS && !state.dirtyNotified) {
      await save({ dirtyNotified: true });
      const text = "The updater has been skipping for a day: local changes in the checkout.";
      return { ...result, notify: true, notification: { title: "Assistant is not updating", text } };
    }
    return result;
  }
  if (state.dirtySince !== undefined) await save({ dirtySince: undefined, dirtyNotified: undefined });
  try {
    await git("fetch", "--quiet", "origin", "main");
  } catch (error) {
    const since = state.fetchFailingSince ?? now;
    if (state.fetchFailingSince === undefined) await save({ fetchFailingSince: since });
    const result = await skip(`could not fetch main: ${(error as Error).message.trim().split("\n")[0]}`);
    if (now - since > DAY_MS && !state.fetchNotified) {
      await save({ fetchNotified: true });
      return { ...result, notify: true, notification: { title: "Assistant is not updating", text: "The updater has not been able to fetch for a day." } };
    }
    return result;
  }
  if (state.fetchFailingSince !== undefined) await save({ fetchFailingSince: undefined, fetchNotified: undefined });
  const from = await git("rev-parse", "HEAD");
  const to = await git("rev-parse", "origin/main");
  if (from !== to && !(await isAncestor(from, to))) return skip("main here has commits that are not on GitHub, so nothing was pulled");

  if (loaded.status !== "ok" && !o.dryRun) {
    // Whatever is checked out is taken as fully applied: there is no way to know better.
    o.log(loaded.status === "missing" ? `first run: treating ${from.slice(0, 7)} as already installed` : `the state file was unreadable, so a retry that was pending is lost: treating ${from.slice(0, 7)} as already installed`);
    await save({});
  }
  // What the steps are planned from: the last fully applied commit when HEAD has it, else the commit checked out now.
  const applied = state.applied && (await isAncestor(state.applied, to)) ? state.applied : undefined;
  const since = applied && (await isAncestor(applied, from)) ? applied : from;
  if (since === to && from === to) {
    await say(`up to date at ${to.slice(0, 7)}`);
    if (!o.dryRun && state.applied !== to) await save({ applied: to });
    return { updated: false, problems: [] };
  }
  if (!o.dryRun && state.failed?.sha === to && now - state.failed.at < HOUR_MS) {
    return skip(`the retry of "${state.failed.step}" at ${to.slice(0, 7)} waits until an hour after it failed`);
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

  /** build.sh deletes the old app before it makes the new one, so keep a copy (ditto keeps the signature) and put it back on failure. */
  const rebuild = async (dir: string) => {
    if (problems.length) return;
    const appName = HELPER_APPS[dir];
    if (!appName) {
      await step(`rebuild ${dir}`, "/bin/sh", [path.join(o.repo, dir, "build.sh")], path.join(o.repo, dir), 900_000);
      return;
    }
    const app = path.join(o.repo, dir, ".build", appName);
    const backupRoot = path.join(o.dataDir, "updater-backup");
    const folder = path.join(backupRoot, path.basename(dir));
    const copy = path.join(folder, appName);
    const ditto = (from: string, to: string) => o.exec("ditto", [from, to], { timeoutMs: QUICK_TIMEOUT_MS }).then(() => true, () => false);
    // A restore removes the partial app first and copies into a path that does not exist: ditto copies INTO an
    // existing folder, which would merge the old app into the new one and break its signature.
    const restore = async () => {
      await rm(app, { recursive: true, force: true });
      return ditto(copy, app);
    };
    let keepFolder = false;
    try {
      // A run killed mid-build leaves the good copy here and the app missing: put it back before anything else.
      if (!existsSync(app) && existsSync(copy) && (await restore())) o.log(`restored the old ${appName} from a copy left by an earlier run`);
      await rm(folder, { recursive: true, force: true });
      await mkdir(folder, { recursive: true });
      const kept = await ditto(app, copy);
      const ok = await step(`rebuild ${dir}`, "/bin/sh", [path.join(o.repo, dir, "build.sh")], path.join(o.repo, dir), 900_000);
      if (!ok && kept) {
        if (await restore()) o.log(`restored the old ${appName} after the failed build`);
        else {
          keepFolder = true;
          o.log(`FAIL could not restore the old ${appName}; its copy is in ${copy}`);
        }
      }
    } finally {
      if (!keepFolder) {
        await rm(folder, { recursive: true, force: true });
        await rmdir(backupRoot).catch(() => undefined);
      }
    }
  };

  // Saved before the pull: killed right after it, HEAD has moved and "the commit before" would be lost.
  if (state.applied === undefined || state.applied !== since) await save({ applied: since });
  if (from !== to) await step("pull", "git", ["-C", o.repo, "merge", "--ff-only", "--quiet", to]);
  if (plan.install) await step("pnpm install", o.pnpm, ["install", "--frozen-lockfile"]);
  for (const dir of plan.rebuild) await rebuild(dir);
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
    // Remember where the retry starts from (the fast-forward may already have moved HEAD) and when to try again.
    await save({ applied: since, notified: key, failed: { sha: to, step: failedStep, at: now } });
    const text = `${problems.length} step(s) failed. See data/updater.log.`;
    return { updated: false, from, to, problems, ...(first ? { notify: true, notification: { title: "Assistant update had a problem", text } } : {}) };
  }
  // Every step passed: this commit counts as applied.
  await save({ applied: to, notified: undefined, failed: undefined });
  if (changed.includes(UPDATER_PLIST)) {
    o.log("the updater's own agent changed: run pnpm run autostart (it is not reloaded while it runs)");
    return { updated: true, from, to, problems, notify: true, notification: { title: "Assistant updated", text: "The updater's own agent changed: run pnpm run autostart to load it." } };
  }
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
    const result = await updateLocked({ repo: REPO_ROOT, uid: process.getuid?.() ?? 501, pnpm, exec: realExec, log, dryRun, dataDir }, { pid: process.pid, isAlive });
    if (result.notify && result.notification) await notify(result.notification.title, result.notification.text);
    else if (result.updated && result.problems.length === 0) await notify("Assistant updated", "The latest version is running.");
    if (result.problems.length) process.exitCode = 1;
  } catch (error) {
    log(`FAIL ${(error as Error).message}`);
    process.exitCode = 1;
  }
}
