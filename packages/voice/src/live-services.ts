import type { DoctorCheck, DoctorResult } from "@assistant/mcp-server";
import type { Run } from "./run.js";

/**
 * The three launchd services live conversation needs, started at login like the
 * brain. The plist files and the install script live in packages/voice-live;
 * the names and ports are here so `pnpm run doctor` (which loads this package) can
 * check them without loading LiveKit into the brain.
 */
export interface LiveService {
  /** The launchd label, also the plist's file name without ".plist". */
  readonly label: string;
  /** How `pnpm run doctor` names it. */
  readonly name: string;
  /** What it does, for the doctor line. */
  readonly role: string;
  /** Answers 200 while the service works. All on 127.0.0.1. */
  readonly probe: string;
  /** Its log, under the repo's data folder. */
  readonly log: string;
}

export const LIVEKIT_PORT = 7880;
export const PAGE_SERVER_PORT = 7890;
export const WORKER_HEALTH_PORT = 7891;

export const LIVE_SERVICES: readonly LiveService[] = [
  {
    label: "com.majed.assistant.livekit",
    name: "live: livekit server",
    role: "the LiveKit server",
    probe: `http://127.0.0.1:${LIVEKIT_PORT}/`,
    log: "data/voice-live-livekit.log",
  },
  {
    label: "com.majed.assistant.voice-live-worker",
    name: "live: worker",
    role: "the live voice worker",
    // agents-js answers 200 only while the worker is registered with the LiveKit server, 503 before.
    probe: `http://127.0.0.1:${WORKER_HEALTH_PORT}/`,
    log: "data/voice-live-worker.log",
  },
  {
    label: "com.majed.assistant.voice-live-page",
    name: "live: page server",
    role: "the room-token server the menu bar helper uses",
    probe: `http://127.0.0.1:${PAGE_SERVER_PORT}/health`,
    log: "data/voice-live-page.log",
  },
];

export const INSTALL_LIVE_SERVICES = "run: pnpm --filter @assistant/voice-live run services:install";

export interface LaunchdState {
  /** False when launchd has no service by that label: it was never installed (or was removed). */
  loaded: boolean;
  running: boolean;
  pid?: number;
  lastExitCode?: string;
}

/**
 * Reads `launchctl print gui/<uid>/<label>` output. Only the top-level `state`,
 * `pid` and `last exit code` lines matter: they start with exactly one tab, while
 * nested blocks (such as event sources with their own `state = active`) have two.
 */
export function parseLaunchctlPrint(stdout: string): LaunchdState {
  const field = (name: string) => new RegExp(`^\\t${name} = (.+)$`, "m").exec(stdout)?.[1]?.trim();
  const state = field("state");
  const pid = Number(field("pid"));
  const lastExitCode = field("last exit code");
  return {
    loaded: true,
    running: state === "running",
    ...(Number.isInteger(pid) && pid > 0 ? { pid } : {}),
    ...(lastExitCode && lastExitCode !== "(never exited)" ? { lastExitCode } : {}),
  };
}

/** Asks launchd about one service. A missing service is not an error: it means "not installed". */
export async function launchdState(run: Run, uid: number, label: string): Promise<LaunchdState | "unknown"> {
  try {
    return parseLaunchctlPrint((await run("launchctl", ["print", `gui/${uid}/${label}`], { timeoutMs: 5_000 })).stdout);
  } catch (error) {
    const e = error as { code?: unknown; stderr?: string; message?: string };
    // launchctl exits 113 with "Could not find service" when the label is not loaded.
    if (e.code === 113 || /could not find service/i.test(`${e.stderr ?? ""} ${e.message}`)) return { loaded: false, running: false };
    return "unknown";
  }
}

const ok = (detail: string): DoctorResult => ({ status: "ok", detail });
const fail = (detail: string, fix: string): DoctorResult => ({ status: "fail", detail, fix });
const warn = (detail: string, fix: string): DoctorResult => ({ status: "skip", detail: `WARNING: ${detail}`, fix });

/**
 * One doctor line per live-conversation service. Not installed is a warning,
 * since live conversation is optional; installed but stopped or not answering
 * is a failure, because the menu bar's "Start conversation" will not work.
 */
export function createLiveServiceChecks(deps: { run: Run; fetch?: typeof fetch; uid?: number }): DoctorCheck[] {
  const doFetch = deps.fetch ?? fetch;
  const uid = deps.uid ?? process.getuid?.() ?? 501;
  return LIVE_SERVICES.map((service) => ({
    name: service.name,
    async run() {
      const state = await launchdState(deps.run, uid, service.label);
      if (state === "unknown") return warn(`could not ask launchd about ${service.label}`, `run: launchctl print gui/${uid}/${service.label}`);
      if (!state.loaded) return warn(`${service.role} is not installed, so live conversation cannot start`, INSTALL_LIVE_SERVICES);
      const seeLog = `see ${service.log} in the repo, then: launchctl kickstart -k gui/${uid}/${service.label}`;
      if (!state.running) {
        return fail(`${service.role} is installed but not running${state.lastExitCode ? ` (last exit: ${state.lastExitCode})` : ""}`, seeLog);
      }
      let status: number;
      try {
        status = (await doFetch(service.probe, { signal: AbortSignal.timeout(3_000) })).status;
      } catch {
        return fail(`${service.role} is running but does not answer on ${new URL(service.probe).host}`, seeLog);
      }
      if (status === 503 && service.label.endsWith("worker")) {
        return fail("the live voice worker is running but not connected to the LiveKit server", "check the live: livekit server line, then " + seeLog);
      }
      if (status !== 200) return fail(`${service.role} answered ${status} on ${new URL(service.probe).host}`, seeLog);
      return ok(`running${state.pid ? ` (pid ${state.pid})` : ""}, answering on ${new URL(service.probe).host}`);
    },
  }));
}
