import { execFileSync } from "node:child_process";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

const LockSchema = z.object({ pid: z.number().int(), ffmpegPid: z.number().int().optional() });

export interface LockDeps {
  /** The command line of a pid, or undefined when there is no such process. */
  commandOf?: (pid: number) => string | undefined;
  kill?: (pid: number) => void;
  isAlive?: (pid: number) => boolean;
}

const defaultAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};
const defaultCommand = (pid: number) => {
  try {
    return execFileSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8" }).trim() || undefined;
  } catch {
    return undefined;
  }
};

export interface RecorderLock {
  /** Records the pid of the ffmpeg now recording, so a crashed recorder's ffmpeg can be found and killed. */
  setFfmpegPid(pid: number | undefined): Promise<void>;
  release(): Promise<void>;
  releaseSync(): void;
}

/**
 * One recorder per clips folder. The lock holds the recorder's pid and the pid of the ffmpeg it is running.
 *  - recorder alive and recognisable (its command line mentions "record" or "dictation-bakeoff"): refuse to start;
 *  - pid alive but not a recorder: refuse, and say how to clear the lock by hand;
 *  - recorder dead: if its ffmpeg is still running and is really an ffmpeg writing into this folder, kill it, then
 *    delete the partial `*.part.wav` files and take the lock.
 */
export async function acquireRecorderLock(dir: string, deps: LockDeps = {}): Promise<RecorderLock> {
  const commandOf = deps.commandOf ?? defaultCommand;
  const kill = deps.kill ?? ((pid: number) => process.kill(pid, "SIGKILL"));
  const alive = deps.isAlive ?? defaultAlive;
  await mkdir(dir, { recursive: true });
  const file = join(dir, "recording.lock");
  const raw = await readFile(file, "utf8").then((t) => t.trim(), () => undefined);
  if (raw !== undefined) {
    const parsed = LockSchema.safeParse(/^\d+$/.test(raw) ? { pid: Number(raw) } : safeJson(raw));
    if (parsed.success && parsed.data.pid !== process.pid) {
      const { pid, ffmpegPid } = parsed.data;
      if (alive(pid)) {
        const command = commandOf(pid) ?? "";
        if (/record|dictation-bakeoff/.test(command)) throw new Error(`another recorder (pid ${pid}) is already using ${dir}`);
        throw new Error(`${file} names pid ${pid}, which is running but is not a recorder (${command || "command unknown"}). If the lock is stale, delete it yourself: rm "${file}"`);
      }
      if (ffmpegPid !== undefined && alive(ffmpegPid)) {
        const command = commandOf(ffmpegPid) ?? "";
        if (/ffmpeg/.test(command) && command.includes(dir)) kill(ffmpegPid);
      }
    }
  }
  const write = (ffmpegPid: number | undefined) => writeFile(file, JSON.stringify({ pid: process.pid, ...(ffmpegPid !== undefined ? { ffmpegPid } : {}) }));
  await write(undefined);
  for (const f of await readdir(dir)) if (f.endsWith(".part.wav") || f.endsWith(".trim.wav")) await rm(join(dir, f), { force: true });
  return {
    setFfmpegPid: write,
    release: () => rm(file, { force: true }),
    releaseSync: () => rmSync(file, { force: true }),
  };
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
