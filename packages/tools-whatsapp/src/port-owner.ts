/**
 * For `pnpm run doctor`: who holds the send helper's port when this process does
 * not, and whether that is the brain launchd started. The helper makes the same
 * decision for itself, in Swift, before it acts (helpers/whatsapp-send).
 * System tools are run by their absolute paths only.
 */
import { execFile } from "node:child_process";
import { basename } from "node:path";
import { promisify } from "node:util";
import type { PortOwner } from "./send-steps.js";

export const BRAIN_LABEL = "com.majed.assistant.brain";
/** The brain's API port (BRAIN_PORT's default). The helper has it compiled in: the process on 8790 must also serve it. */
export const BRAIN_API_PORT = 8787;
/** Set to "brain" by the brain service only (apps/brain main.ts), so only it takes the helper's port. */
export const BRAIN_PROCESS_ENV = "ASSISTANT_PROCESS";
const run = promisify(execFile);

/** The pid launchd reports for a running job, from `launchctl print`; undefined when it is not running. */
export function parseLaunchctlPid(text: string): number | undefined {
  let pid: number | undefined;
  let running = false;
  for (const line of text.split("\n")) {
    // Only the job's own lines, one tab in: nested sections are indented further.
    if (line === "\tstate = running") running = true;
    const match = /^\tpid = (\d+)$/.exec(line);
    if (match) pid = Number(match[1]);
  }
  return running && pid !== undefined && pid > 1 ? pid : undefined;
}

/** Executables a launcher chain may hold between launchd's job and the brain's process. */
export const LAUNCHER_NAMES = new Set(["node", "sh"]);
/** At most this many parent steps from the listener up to launchd's pid for the label. */
export const MAX_HOPS = 4;

export interface ListenerFacts {
  /** launchd's pid for com.majed.assistant.brain, when it is running. */
  brain: number | undefined;
  parentOf(pid: number): number | undefined;
  /** The executable's file name. */
  nameOf(pid: number): string | undefined;
  /** The process also listens on the brain's API port: the same process serves the brain. */
  servesApi(pid: number): boolean;
}

/**
 * True only for the brain's own process: it also serves the brain's API port, and its chain up to launchd's
 * pid for the label is the launcher chain (node and sh only, at most 4 steps). Tools the brain starts for
 * other work (Claude Code, test runs) are descendants too, but never qualify. The helper's Swift twin decides
 * the same way.
 */
export function listenerIsBrain(listener: number, facts: ListenerFacts): boolean {
  const { brain } = facts;
  if (brain === undefined || brain <= 1 || !facts.servesApi(listener)) return false;
  let pid = listener;
  for (let hop = 0; hop <= MAX_HOPS; hop++) {
    const name = facts.nameOf(pid);
    if (name === undefined || !LAUNCHER_NAMES.has(name)) return false;
    if (pid === brain) return true;
    const parent = facts.parentOf(pid);
    if (hop === MAX_HOPS || parent === undefined || parent <= 1 || parent === pid) return false;
    pid = parent;
  }
  return false;
}

const listenersOn = (port: number) =>
  run("/usr/sbin/lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"], { timeout: 5_000 })
    .then(({ stdout }) => [...new Set(String(stdout).split("\n").filter(Boolean).map(Number))].filter((n) => n > 0))
    .catch(() => [] as number[]);

/** The real facts on this Mac, read only: nothing is bound. Undefined when nothing listens on the port. */
export async function findPortOwner(port: number, apiPort: number): Promise<PortOwner | undefined> {
  const listeners = await listenersOn(port);
  if (listeners.length === 0) return undefined;
  const api = await listenersOn(apiPort);
  const brain = await run("/bin/launchctl", ["print", `gui/${process.getuid?.() ?? 0}/${BRAIN_LABEL}`], { timeout: 5_000 })
    .then(({ stdout }) => parseLaunchctlPid(String(stdout)))
    .catch(() => undefined);
  const procs = new Map<number, { ppid: number; name: string }>();
  const ps = await run("/bin/ps", ["-A", "-o", "pid=,ppid=,comm="], { timeout: 5_000 }).then(({ stdout }) => String(stdout)).catch(() => "");
  for (const line of ps.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line);
    if (match) procs.set(Number(match[1]), { ppid: Number(match[2]), name: basename(String(match[3]).trim()) });
  }
  const facts: ListenerFacts = {
    brain,
    parentOf: (pid) => procs.get(pid)?.ppid,
    nameOf: (pid) => procs.get(pid)?.name,
    servesApi: (pid) => api.includes(pid),
  };
  return { pid: listeners[0] as number, brain: listeners.every((pid) => listenerIsBrain(pid, facts)) };
}
