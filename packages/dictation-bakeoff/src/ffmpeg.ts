import { execFile, spawn, type ChildProcess } from "node:child_process";
import { rename, rm } from "node:fs/promises";
import { unlinkSync } from "node:fs";
import { promisify } from "node:util";
import { readFile } from "node:fs/promises";
import { wavSeconds } from "./wav.ts";

const execFileAsync = promisify(execFile);
export const FFMPEG = process.env.FFMPEG || "ffmpeg";

export interface AudioDevice {
  index: number;
  name: string;
}

/** Reads the "AVFoundation audio devices" part of `ffmpeg -f avfoundation -list_devices true -i ""` (stderr). */
export function parseAudioDevices(stderr: string): AudioDevice[] {
  const devices: AudioDevice[] = [];
  let inAudio = false;
  for (const line of stderr.split("\n")) {
    if (/AVFoundation audio devices/i.test(line)) inAudio = true;
    else if (/AVFoundation video devices/i.test(line)) inAudio = false;
    else if (inAudio) {
      const m = /\[(\d+)\]\s+(.+?)\s*$/.exec(line);
      if (m) devices.push({ index: Number(m[1]), name: m[2]! });
    }
  }
  return devices;
}

export async function listAudioDevices(ffmpeg = FFMPEG): Promise<AudioDevice[]> {
  // ffmpeg exits non-zero after listing; the list is on stderr either way.
  const stderr = await execFileAsync(ffmpeg, ["-hide_banner", "-f", "avfoundation", "-list_devices", "true", "-i", ""]).then(
    (r) => r.stderr,
    (e: { stderr?: string }) => e.stderr ?? "",
  );
  return parseAudioDevices(stderr);
}

/** The input half of the command: an avfoundation microphone by its ffmpeg index. Tests pass a lavfi source instead. */
export const microphoneInput = (deviceIndex: number): string[] => ["-f", "avfoundation", "-i", `:${deviceIndex}`];

/** argv for 16 kHz mono 16-bit WAV. `-progress pipe:1` makes ffmpeg report on stdout once it is really capturing. */
export function recordArgs(input: readonly string[], outFile: string): string[] {
  return ["-hide_banner", "-loglevel", "error", "-nostats", "-progress", "pipe:1", "-y", ...input, "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", outFile];
}

export interface Recording {
  pid: number | undefined;
  /** Resolves once ffmpeg is capturing audio; rejects if it exits first (no permission, wrong device). */
  ready: Promise<void>;
  /** Ends the recording cleanly (ffmpeg finalises the WAV header) and resolves when the file is complete. */
  stop(): Promise<void>;
}

const active = new Map<ChildProcess, string>();

/** Synchronous and last-resort: tell every running recording to quit, kill it, and delete its partial file. */
export function killAllRecordingsNow(): void {
  for (const [child, file] of active) {
    try {
      child.stdin?.write("q");
    } catch {}
    try {
      child.kill("SIGKILL");
    } catch {}
    try {
      unlinkSync(file);
    } catch {}
  }
  active.clear();
}

let cleanupInstalled = false;
/** On exit, SIGINT, SIGTERM and uncaught errors, no ffmpeg is left recording the microphone. */
export function installRecordingCleanup(): void {
  if (cleanupInstalled) return;
  cleanupInstalled = true;
  process.on("exit", killAllRecordingsNow);
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(signal, () => {
      killAllRecordingsNow();
      process.exit(130);
    });
  }
  process.on("uncaughtException", (error) => {
    killAllRecordingsNow();
    console.error(error);
    process.exit(1);
  });
}

export interface RecordingOptions {
  ffmpeg?: string;
  /** Named in the error when the microphone gives no audio in time. */
  deviceName?: string;
  /** How long ffmpeg has to start capturing before it is killed. Default 10 s. */
  readyTimeoutMs?: number;
}

export function startRecording(input: readonly string[], outFile: string, options: RecordingOptions = {}): Recording {
  const ffmpeg = options.ffmpeg ?? FFMPEG;
  const child = spawn(ffmpeg, recordArgs(input, outFile), { stdio: ["pipe", "pipe", "pipe"] });
  active.set(child, outFile);
  let stderr = "";
  child.stderr?.on("data", (d: Buffer) => (stderr += d.toString()));
  const exited = new Promise<void>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => {
      active.delete(child);
      if (code === 0 || code === 255) resolve();
      else reject(new Error(`ffmpeg exited ${code}: ${stderr.trim() || "no message"}`));
    });
  });
  exited.catch(() => {});
  const ready = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`no audio from ${options.deviceName ? `"${options.deviceName}"` : "the input device"} after ${(options.readyTimeoutMs ?? 10_000) / 1000} s: is the microphone allowed for this terminal, and is the device connected?`));
    }, options.readyTimeoutMs ?? 10_000);
    child.stdout?.on("data", (d: Buffer) => {
      const m = /out_time_(?:us|ms)=(\d+)/.exec(d.toString());
      if (m && Number(m[1]) > 0) {
        clearTimeout(timer);
        resolve();
      }
    });
    exited.then(
      () => {
        clearTimeout(timer);
        reject(new Error("ffmpeg stopped before it started capturing"));
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
  ready.catch(() => {});
  return {
    pid: child.pid,
    ready,
    stop: async () => {
      try {
        child.stdin?.write("q");
        child.stdin?.end();
      } catch {}
      const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
      try {
        await exited;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

/** Cuts `tailSeconds` off the end of a WAV in place (never more than half of it). Returns the seconds actually cut. */
export async function trimTail(file: string, tailSeconds: number, ffmpeg = FFMPEG): Promise<number> {
  const seconds = wavSeconds(await readFile(file));
  const cut = Math.min(tailSeconds, seconds / 2);
  const temp = `${file}.trim.wav`;
  await execFileAsync(ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", "-i", file, "-t", String(seconds - cut), "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", temp]);
  await rename(temp, file);
  return cut;
}

export async function discard(file: string): Promise<void> {
  await rm(file, { force: true });
}

/** Converts any audio file to the 16 kHz mono 16-bit WAV the engines take. */
export async function toWav16k(input: string, output: string, ffmpeg = FFMPEG): Promise<void> {
  await execFileAsync(ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", "-i", input, "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", output]);
}
