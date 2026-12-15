import { spawn, execFile, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";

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

/** argv for 16 kHz mono 16-bit WAV from an avfoundation input device. */
export function recordArgs(deviceIndex: number, outFile: string): string[] {
  return ["-hide_banner", "-loglevel", "error", "-y", "-f", "avfoundation", "-i", `:${deviceIndex}`, "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", outFile];
}

export interface Recording {
  /** Ends the recording cleanly (ffmpeg finalises the WAV header) and resolves when the file is complete. */
  stop(): Promise<void>;
}

export function startRecording(deviceIndex: number, outFile: string, ffmpeg = FFMPEG): Recording {
  const child: ChildProcess = spawn(ffmpeg, recordArgs(deviceIndex, outFile), { stdio: ["pipe", "ignore", "pipe"] });
  let stderr = "";
  child.stderr?.on("data", (d: Buffer) => (stderr += d.toString()));
  const exited = new Promise<void>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => (code === 0 || code === 255 ? resolve() : reject(new Error(`ffmpeg exited ${code}: ${stderr.trim()}`))));
  });
  exited.catch(() => {});
  return {
    stop: async () => {
      child.stdin?.write("q");
      child.stdin?.end();
      await exited;
    },
  };
}

/** Converts any audio file to the 16 kHz mono 16-bit WAV the engines take. */
export async function toWav16k(input: string, output: string, ffmpeg = FFMPEG): Promise<void> {
  await execFileAsync(ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", "-i", input, "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", output]);
}
