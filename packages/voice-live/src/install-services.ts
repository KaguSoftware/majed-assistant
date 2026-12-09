/**
 * Installs the three live conversation services (LiveKit server, worker, page
 * server) as launchd agents that start at login, like the brain. Majed runs it
 * by hand once:
 *
 *   pnpm --filter @assistant/voice-live run services:install
 *   pnpm --filter @assistant/voice-live run services:install --dry-run
 *   pnpm --filter @assistant/voice-live run services:install --uninstall
 *
 * --dry-run fills in the plists, checks them with plutil and prints where they
 * are and the launchctl commands, without touching ~/Library/LaunchAgents.
 */
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir, networkInterfaces, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { LIVEKIT_PORT, LIVE_SERVICES, PAGE_SERVER_PORT, WORKER_HEALTH_PORT, keychainSecret, launchdState, systemRun, type Run } from "@assistant/voice";
import { prepareLaunch } from "./livekit-launch.js";

const PACKAGE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const TEMPLATE_DIR = join(PACKAGE_DIR, "launchd");
export const REPO_DIR = resolve(PACKAGE_DIR, "../..");

/** The order they start in: the server first, so the worker can register at once. */
export const INSTALL_ORDER = ["com.majed.assistant.livekit", "com.majed.assistant.voice-live-page", "com.majed.assistant.voice-live-worker"] as const;

export interface PlistValues {
  REPO_PATH: string;
  PNPM_PATH: string;
  LIVEKIT_SERVER_PATH: string;
  PATH_VALUE: string;
}

const PLACEHOLDERS = ["REPO_PATH", "PNPM_PATH", "LIVEKIT_SERVER_PATH", "PATH_VALUE"] as const;

const xml = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Fills a template's placeholders. Values are XML-escaped; a placeholder left over is an error, never installed. */
export function renderPlist(template: string, values: PlistValues): string {
  let out = template;
  for (const name of PLACEHOLDERS) out = out.split(name).join(xml(values[name]));
  const left = PLACEHOLDERS.filter((name) => out.includes(name));
  if (left.length > 0) throw new Error(`placeholders left in the plist: ${left.join(", ")}`);
  return out;
}

/** PATH for the services: the folders of the tools they run, then the usual ones. No duplicates. */
export function pathValue(binaries: readonly string[]): string {
  return [...new Set([...binaries.map((bin) => dirname(bin)), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"])].join(":");
}

async function which(run: Run, name: string, fix: string): Promise<string> {
  try {
    const found = (await run("/usr/bin/which", [name], { timeoutMs: 5_000 })).stdout.trim();
    if (found) return found;
  } catch {
    // Reported below.
  }
  throw new Error(`${name} not found. ${fix}`);
}

/** The launchctl commands for installing, in order. Booting out first makes a re-install pick up changes. */
export function installCommands(uid: number, agentsDir: string): string[][] {
  return INSTALL_ORDER.flatMap((label) => [
    ["launchctl", "bootout", `gui/${uid}/${label}`],
    ["launchctl", "bootstrap", `gui/${uid}`, join(agentsDir, `${label}.plist`)],
  ]);
}

/** The ports the services take: LiveKit signalling and media, the page server, the worker's health check. */
export const SERVICE_PORTS: ReadonlyArray<{ port: number; protocol: "TCP" | "UDP"; what: string }> = [
  { port: LIVEKIT_PORT, protocol: "TCP", what: "the LiveKit server" },
  { port: 7882, protocol: "UDP", what: "the LiveKit server's media" },
  { port: PAGE_SERVER_PORT, protocol: "TCP", what: "the page server" },
  { port: WORKER_HEALTH_PORT, protocol: "TCP", what: "the worker's health check" },
];

/**
 * Processes, other than these services themselves, that already hold one of their ports: usually
 * the LiveKit server, worker or page server started by hand in a terminal. Installing over them
 * would leave a job that fails and restarts every 10 seconds, so the install stops and names them.
 */
export async function portsHeldByOthers(run: Run, uid: number): Promise<Array<{ port: number; protocol: string; what: string; pid: number; command: string }>> {
  const ours = new Set<number>();
  for (const label of INSTALL_ORDER) {
    const state = await launchdState(run, uid, label);
    if (state !== "unknown" && state.pid) ours.add(state.pid);
  }
  // The worker and page server run under pnpm, so the process on the port is a child of the job's pid.
  if (ours.size > 0) {
    try {
      const rows = (await run("/bin/ps", ["-A", "-o", "pid=,ppid="], { timeoutMs: 5_000 })).stdout
        .split("\n")
        .map((line) => line.trim().split(/\s+/).map(Number))
        .filter((row): row is [number, number] => row.length === 2 && row.every((n) => Number.isInteger(n)));
      for (let grew = true; grew; ) {
        grew = false;
        for (const [pid, ppid] of rows) {
          if (ours.has(ppid) && !ours.has(pid)) {
            ours.add(pid);
            grew = true;
          }
        }
      }
    } catch {
      // Without the process list, only the jobs' own pids count as ours.
    }
  }
  const held = [];
  for (const { port, protocol, what } of SERVICE_PORTS) {
    let stdout = "";
    try {
      const filter = protocol === "TCP" ? ["-iTCP:" + port, "-sTCP:LISTEN"] : ["-iUDP:" + port];
      stdout = (await run("/usr/sbin/lsof", ["-nP", "-t", ...filter], { timeoutMs: 5_000 })).stdout;
    } catch {
      // lsof exits 1 when nothing holds the port.
    }
    for (const pid of stdout.split("\n").map(Number).filter((n) => Number.isInteger(n) && n > 0)) {
      if (ours.has(pid)) continue;
      let command = "unknown";
      try {
        command = (await run("/bin/ps", ["-o", "comm=", "-p", String(pid)], { timeoutMs: 5_000 })).stdout.trim() || command;
      } catch {
        // Gone already, or not ours to read.
      }
      held.push({ port, protocol, what, pid, command });
    }
  }
  return held;
}

/** Waits until launchd no longer has `label`. Bootstrapping while the old job is still going away fails ("Bootstrap failed: 5"). */
export async function waitUntilGone(run: Run, uid: number, label: string, sleep: (ms: number) => Promise<void>, attempts = 50): Promise<void> {
  for (let i = 0; i < attempts; i++) {
    const state = await launchdState(run, uid, label);
    if (state !== "unknown" && !state.loaded) return;
    await sleep(200);
  }
  throw new Error(`${label} is still stopping after ${(attempts * 200) / 1000} seconds. Run this again in a moment.`);
}

export interface InstallOptions {
  mode: "install" | "dry-run" | "uninstall";
  run?: Run;
  uid?: number;
  repoDir?: string;
  agentsDir?: string;
  /** Where --dry-run writes the filled-in plists. A new temp folder by default. */
  outDir?: string;
  log?: (line: string) => void;
  /** Replaced in tests. */
  sleep?: (ms: number) => Promise<void>;
  /** Settings by name (LIVEKIT_BIND, LIVE_PUBLIC_URL, the key pair). Default: the environment after loading .env.local. */
  env?: (name: string) => string | undefined;
  /** The Keychain, by name. Default: the brain's Keychain service. */
  secret?: (name: string) => Promise<string | undefined>;
  interfaces?: typeof networkInterfaces;
}

export async function installServices(options: InstallOptions): Promise<{ written: string[]; commands: string[][] }> {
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
    for (const label of [...INSTALL_ORDER].reverse()) {
      await exec(["launchctl", "bootout", `gui/${uid}/${label}`], true);
      await rm(join(agentsDir, `${label}.plist`), { force: true });
      log(`stopped and removed ${label}`);
    }
    return { written: [], commands };
  }

  // The same checks the LiveKit launcher makes at start: a service that would only refuse to start is not installed.
  if (!options.env) {
    const envFile = join(repo, ".env.local");
    if (existsSync(envFile)) process.loadEnvFile(envFile);
  }
  const launch = await prepareLaunch({
    env: options.env ?? ((name) => process.env[name]),
    secret: options.secret ?? keychainSecret(run),
    interfaces: options.interfaces ?? networkInterfaces,
  });
  if (!launch.ok) {
    const message = `the LiveKit server would refuse to start: ${launch.problem}`;
    if (options.mode === "install") throw new Error(message);
    log(`note: ${message}`);
  }

  const held = await portsHeldByOthers(run, uid);
  if (held.length > 0) {
    const lines = held.map((h) => `port ${h.port}/${h.protocol} (${h.what}) is held by pid ${h.pid} (${h.command})`);
    const pids = [...new Set(held.map((h) => h.pid))];
    const them = pids.length === 1 ? "it" : "them";
    const message = `${lines.join("; ")}. Stop ${them} first (Ctrl+C in the terminal that started ${them}, or: kill ${pids.join(" ")}), then run this again.`;
    if (options.mode === "install") throw new Error(message);
    log(`note: ${message}`);
  }

  const pnpm = await which(run, "pnpm", "Install pnpm, then run this again.");
  const livekit = await which(run, "livekit-server", "Run: brew install livekit");
  const node = await which(run, "node", "Install Node 22.13 or newer.");
  const values: PlistValues = { REPO_PATH: repo, PNPM_PATH: pnpm, LIVEKIT_SERVER_PATH: livekit, PATH_VALUE: pathValue([pnpm, livekit, node]) };

  const outDir = options.mode === "dry-run" ? (options.outDir ?? (await mkdtemp(join(tmpdir(), "voice-live-launchd-")))) : agentsDir;
  await mkdir(outDir, { recursive: true });
  // launchd opens the log files but does not make their folder.
  if (options.mode === "install") await mkdir(join(repo, "data"), { recursive: true });

  const written: string[] = [];
  for (const label of INSTALL_ORDER) {
    const rendered = renderPlist(await readFile(join(TEMPLATE_DIR, `${label}.plist`), "utf8"), values);
    const staged = join(await mkdtemp(join(tmpdir(), "voice-live-plist-")), `${label}.plist`);
    await writeFile(staged, rendered);
    // A broken plist is caught here, before launchd sees it.
    await run("/usr/bin/plutil", ["-lint", staged], { timeoutMs: 5_000 });
    const target = join(outDir, `${label}.plist`);
    await copyFile(staged, target);
    await rm(dirname(staged), { recursive: true, force: true });
    written.push(target);
  }

  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  for (const [command, ...args] of installCommands(uid, agentsDir)) {
    const bootout = args[0] === "bootout";
    await exec([command!, ...args], bootout);
    if (bootout && options.mode === "install") await waitUntilGone(run, uid, args[1]!.split("/").at(-1)!, sleep);
  }

  if (options.mode === "dry-run") {
    log(`filled-in plists (nothing installed): ${outDir}`);
    log("an install would then run:");
    for (const args of commands) log(`  ${args.join(" ")}`);
  } else {
    log(`installed ${LIVE_SERVICES.length} services in ${agentsDir}; check them with: pnpm run doctor`);
  }
  return { written, commands };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const mode = argv.includes("--uninstall") ? "uninstall" : argv.includes("--dry-run") ? "dry-run" : "install";
  installServices({ mode }).catch((error: unknown) => {
    console.error(`services:install failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
