import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import net from "node:net";
import { basename, join } from "node:path";
import { z } from "zod";
import { wavPcm16k } from "../wav.ts";
import type { Availability } from "./types.ts";

export interface MlxSettings {
  /** The Python environment mlx-audio was installed into; its bin/ holds the two commands. */
  venv: string;
  exists?: (path: string) => boolean;
  /** Where Hugging Face keeps downloaded models. Nothing is ever downloaded: HF_HUB_OFFLINE=1 is always set. */
  hubCache?: string;
  startTimeoutMs?: number;
  /** Where the server writes a temporary copy of every upload. Default /tmp. */
  tmpDir?: string;
  /** Where each run's pid file is kept (the results folder), so a later run can reap an orphan. */
  stateDir?: string;
  /** The harness process that owns the server (default: this process). Tests use another pid to stand in for a second run. */
  harnessPid?: number;
}

export const DEFAULT_MLX_VENV = join(homedir(), ".local", "share", "habibi-speech", "venv");
export const mlxBin = (s: MlxSettings, name: "mlx_audio.server" | "mlx_audio.stt.generate") => join(s.venv, "bin", name);

/** Both commands exist and the model is already in the local cache. Missing either is `unavailable`, never a download. */
export function mlxAvailable(s: MlxSettings, repo: string, needs: "server" | "cli"): Availability {
  const exists = s.exists ?? existsSync;
  const bin = mlxBin(s, needs === "server" ? "mlx_audio.server" : "mlx_audio.stt.generate");
  if (!exists(bin)) return { ok: false, reason: `${basename(bin)} not found in ${s.venv}/bin` };
  const hub = s.hubCache ?? process.env.HF_HUB_CACHE ?? join(process.env.HF_HOME ?? join(homedir(), ".cache", "huggingface"), "hub");
  if (!exists(join(hub, `models--${repo.replace("/", "--")}`))) return { ok: false, reason: `model ${repo} is not downloaded (looked in ${hub})` };
  return { ok: true };
}

/** Always offline: a missing model is an error, never a download. */
export const OFFLINE_ENV = { HF_HUB_OFFLINE: "1" } as const;

export const MLX_MODELS = {
  qwen3: "mlx-community/Qwen3-ASR-1.7B-8bit",
  nemotron: "mlx-community/nemotron-3.5-asr-streaming-0.6b-8bit",
  cohere: "mlx-community/cohere-transcribe-2.0-8bit",
} as const;

// ── responses and events, all validated ──────────────────────────────────────────────────────────────────────────────
export const TranscriptionResponseSchema = z.object({ text: z.string() }).loose();
export const CliResultSchema = z.object({ text: z.string() }).loose();
const WsEnvelopeSchema = z.object({ type: z.string() }).loose();
const WsDeltaSchema = z.object({ delta: z.string() }).loose();
const WsCompletedSchema = z.object({ transcript: z.string() }).loose();
const WsErrorSchema = z.object({ error: z.object({ message: z.string() }).loose() }).loose();

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface StreamResult {
  text: string;
  /** Seconds from the start of the speech (the clip's own first non-silent audio) to the first partial text. */
  firstDeltaSeconds: number | undefined;
  /** Seconds from the last audio chunk to the completed transcript. */
  lagSeconds: number;
  /** Seconds from the first chunk to the completed transcript. */
  totalSeconds: number;
}

/** The server writes each upload to /tmp/<epoch>.<fraction>_<32 hex>.wav (mode 644) and SIGKILL skips its cleanup. */
export const SERVER_TMP_PATTERN = /^\d+\.\d+_[0-9a-f]{32}\.wav$/;

/**
 * Deletes the server's temporary copies of the clips: files named exactly like the server names them, regular files
 * (a symlink is never followed or removed), owned by this user, modified since `sinceMs` (a second of slack). Returns how many.
 */
export function removeServerTempFiles(dir: string, sinceMs: number): number {
  let removed = 0;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return 0;
  }
  for (const name of names) {
    if (!SERVER_TMP_PATTERN.test(name)) continue;
    const path = join(dir, name);
    try {
      const st = lstatSync(path);
      if (!st.isFile() || st.isSymbolicLink() || st.uid !== process.getuid?.() || st.mtimeMs < sinceMs - 1000) continue;
      unlinkSync(path);
      removed++;
    } catch {}
  }
  return removed;
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};
const commandOf = (pid: number) => {
  try {
    return execFileSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8" }).trim();
  } catch {
    return "";
  }
};

/** One file per run, named by the run, so two runs never share (or kill) each other's server. */
const PidFileSchema = z.object({ harnessPid: z.number().int(), pid: z.number().int(), port: z.number().int(), startedAt: z.number(), pending: z.boolean().optional() });
type PidRecord = z.infer<typeof PidFileSchema> & { file: string };
const PID_FILE_PATTERN = /^mlx-server\..+\.json$/;
/** A harness is a bake-off or selftest process: a reused pid that is something else does not count as a live run. */
const isHarnessCommand = (command: string) => /bakeoff|selftest/.test(command);

// Every server this process started, so a signal handler can stop them and an exit handler can kill them synchronously.
const instances = new Set<MlxServer>();
export function killMlxServersNow(): void {
  for (const server of instances) server.killNow();
}
let cleanupInstalled = false;
/**
 * On exit, Ctrl-C and SIGTERM no mlx_audio server is left running and no copy of a clip is left in /tmp. Signals stop
 * each server politely first (SIGTERM, up to 3 s, then SIGKILL); the exit handler is the synchronous last resort.
 */
export function installMlxCleanup(): void {
  if (cleanupInstalled) return;
  cleanupInstalled = true;
  process.on("exit", killMlxServersNow);
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(signal, () => {
      void Promise.allSettled([...instances].map((s) => s.stop())).finally(() => process.exit(130));
    });
  }
}

/** One `mlx_audio.server` on a spare 127.0.0.1 port, started on first use and stopped by `stop()`. It loads each model on that model's first request. */
export class MlxServer {
  private starting: Promise<string> | undefined;
  private child: ChildProcess | undefined;
  private startedAt = 0;
  private myFile: string | undefined;
  private port = 0;

  constructor(
    private readonly settings: MlxSettings,
    /** Nemotron's streaming delay: the server allows 80, 320, 560 or 1120. */
    private readonly delayMs: 80 | 320 | 560 | 1120 = 320,
  ) {
    instances.add(this);
  }

  private get tmpDir() {
    return this.settings.tmpDir ?? "/tmp";
  }
  private get harnessPid() {
    return this.settings.harnessPid ?? process.pid;
  }

  private records(): PidRecord[] {
    const dir = this.settings.stateDir;
    if (!dir) return [];
    let names: string[];
    try {
      names = readdirSync(dir).filter((n) => PID_FILE_PATTERN.test(n));
    } catch {
      return [];
    }
    const out: PidRecord[] = [];
    for (const name of names) {
      const file = join(dir, name);
      try {
        out.push({ ...PidFileSchema.parse(JSON.parse(readFileSync(file, "utf8"))), file });
      } catch {
        rmSync(file, { force: true });
      }
    }
    return out;
  }

  /** Another bake-off that is still running (and still its harness: the command line says so). */
  private isLiveRun(r: PidRecord): boolean {
    return r.file !== this.myFile && !r.pending && alive(r.harnessPid) && isHarnessCommand(commandOf(r.harnessPid));
  }

  /**
   * Cleans up after runs that are over. A run that died without cleaning up (harness gone, or no longer a harness) has
   * its server stopped if it is still the process that was started (same port on its command line). Then, only when no
   * other run's server is alive, the clip copies written since each finished run started are deleted and its pid file
   * removed; while another run is alive its files and the finished runs' files are left for a later sweep.
   */
  private settle(): void {
    const records = this.records();
    if (records.some((r) => this.isLiveRun(r))) return;
    for (const r of records) {
      if (r.file === this.myFile && !r.pending) continue;
      if (alive(r.pid) && commandOf(r.pid).includes(`--port ${r.port}`)) {
        try {
          process.kill(r.pid, "SIGKILL");
        } catch {}
      }
      removeServerTempFiles(this.tmpDir, r.startedAt);
      rmSync(r.file, { force: true });
    }
  }

  /** `http://127.0.0.1:<port>`, starting the server if needed. */
  start(): Promise<string> {
    this.starting ??= this.launch();
    return this.starting;
  }

  /** Stops servers left by runs whose harness is gone (politely first), then settles. A live run is never touched. */
  async reapOrphan(): Promise<void> {
    for (const r of this.records()) {
      if (r.file === this.myFile || this.isLiveRun(r)) continue;
      if (alive(r.pid) && commandOf(r.pid).includes(`--port ${r.port}`)) {
        try {
          process.kill(r.pid, "SIGTERM");
        } catch {}
        for (let i = 0; i < 60 && alive(r.pid); i++) await sleep(50);
      }
      writeFileSync(r.file, JSON.stringify({ harnessPid: r.harnessPid, pid: r.pid, port: r.port, startedAt: r.startedAt, pending: true }));
    }
    this.settle();
  }

  private async launch(): Promise<string> {
    await this.reapOrphan();
    const port = await sparePort();
    this.port = port;
    this.startedAt = Date.now();
    const child = spawn(mlxBin(this.settings, "mlx_audio.server"), ["--host", "127.0.0.1", "--port", String(port), "--realtime-transcription-delay-ms", String(this.delayMs)], {
      env: { ...process.env, ...OFFLINE_ENV },
      stdio: ["ignore", "ignore", "pipe"],
    });
    this.child = child;
    if (this.settings.stateDir && child.pid !== undefined) {
      await mkdir(this.settings.stateDir, { recursive: true });
      this.myFile = join(this.settings.stateDir, `mlx-server.${this.harnessPid}-${this.startedAt}.json`);
      this.writeMine(child.pid, port, false);
    }
    let stderr = "";
    child.stderr?.on("data", (d: Buffer) => (stderr = (stderr + d.toString()).slice(-2000)));
    let exited = false;
    child.on("exit", () => {
      exited = true;
    });
    child.on("error", () => (exited = true));
    const base = `http://127.0.0.1:${port}`;
    const deadline = Date.now() + (this.settings.startTimeoutMs ?? 60_000);
    try {
      while (Date.now() < deadline) {
        if (exited) throw new Error(`mlx_audio.server exited while starting: ${stderr.trim().split("\n").slice(-2).join(" | ")}`);
        try {
          await fetch(`${base}/`, { signal: AbortSignal.timeout(1000) });
          return base;
        } catch {
          await sleep(200);
        }
      }
      throw new Error("mlx_audio.server did not answer in time");
    } catch (error) {
      await this.stop();
      this.starting = undefined;
      throw error;
    }
  }

  private writeMine(pid: number, port: number, pending: boolean): void {
    if (!this.myFile) return;
    writeFileSync(this.myFile, JSON.stringify({ harnessPid: this.harnessPid, pid, port, startedAt: this.startedAt, ...(pending ? { pending: true } : {}) }));
  }

  /** Marks this run finished (its server is gone) and sweeps if nothing else is running. */
  private finish(pid: number | undefined): void {
    if (this.myFile && pid !== undefined) this.writeMine(pid, this.port, true);
    if (this.myFile) this.settle();
    else if (this.startedAt) removeServerTempFiles(this.tmpDir, this.startedAt);
  }

  /** Last resort for an exit handler: SIGKILL, then the same pid-file and temp-file settling, all synchronous. */
  killNow(): void {
    const child = this.child;
    this.child = undefined;
    this.starting = undefined;
    if (child) {
      try {
        child.kill("SIGKILL");
      } catch {}
    }
    this.finish(child?.pid);
  }

  /** SIGTERM, up to 3 s for the server to go, then SIGKILL; then this run is settled (see `settle`). Safe to call any number of times. */
  async stop(): Promise<void> {
    const child = this.child;
    this.child = undefined;
    this.starting = undefined;
    if (child && child.exitCode === null && child.signalCode === null) {
      const gone = new Promise<void>((resolve) => child.once("exit", () => resolve()));
      child.kill("SIGTERM");
      const timer = setTimeout(() => child.kill("SIGKILL"), 3000);
      await gone;
      clearTimeout(timer);
    }
    this.finish(child?.pid);
  }

  /** POST /v1/audio/transcriptions. The server cannot take vocabulary for Qwen3 this way. One retry on a 500 (the server sometimes fails to open its temporary file); the caller is told, and that clip's time is left out of the speed figures. */
  async transcribe(model: string, language: string, wavPath: string): Promise<{ text: string; retried: boolean }> {
    const base = await this.start();
    const bytes = await readFile(wavPath);
    for (let attempt = 0; ; attempt++) {
      const form = new FormData();
      form.append("file", new Blob([new Uint8Array(bytes)], { type: "audio/wav" }), "clip.wav");
      form.append("model", model);
      form.append("language", language);
      form.append("response_format", "json");
      const response = await fetch(`${base}/v1/audio/transcriptions`, { method: "POST", body: form, signal: AbortSignal.timeout(120_000) });
      if (response.status === 500 && attempt === 0) {
        await sleep(200);
        continue;
      }
      if (!response.ok) throw new Error(`mlx_audio.server answered ${response.status}`);
      return { text: TranscriptionResponseSchema.parse(await response.json()).text.trim(), retried: attempt > 0 };
    }
  }

  /**
   * The realtime WebSocket (/v1/realtime): the clip's PCM is sent in `chunkMs` pieces paced at real time, then committed
   * by hand (no server_vad, which would load another model). The language cannot be set here: auto only. The sample
   * rate is declared with session.update (16000), which the server answers with session.updated; without it the server
   * assumes 24000.
   */
  async stream(model: string, wavPath: string, chunkMs = 100): Promise<StreamResult> {
    const base = await this.start();
    const pcm = wavPcm16k(await readFile(wavPath));
    const chunkBytes = (16000 * 2 * chunkMs) / 1000;
    const ws = new WebSocket(`${base.replace("http", "ws")}/v1/realtime?model=${encodeURIComponent(model)}`);
    const deltas: string[] = [];
    let startedAt = 0;
    let firstDeltaAt: number | undefined;
    let lastChunkAt = 0;
    let completed: { text: string; at: number } | undefined;
    let failure: Error | undefined;
    const waits = new Set<() => void>();
    const wake = () => {
      for (const w of [...waits]) w();
    };
    const until = async (done: () => boolean, ms: number, what: string) => {
      const deadline = Date.now() + ms;
      while (!done()) {
        if (failure) throw failure;
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 50);
          const w = () => {
            clearTimeout(t);
            waits.delete(w);
            resolve();
          };
          waits.add(w);
        });
      }
    };
    const seen = new Set<string>();
    ws.onmessage = (event) => {
      try {
        const envelope = WsEnvelopeSchema.parse(JSON.parse(String(event.data)));
        seen.add(envelope.type);
        if (envelope.type === "error") failure = new Error(`realtime error: ${WsErrorSchema.parse(envelope).error.message}`);
        else if (envelope.type === "conversation.item.input_audio_transcription.delta") {
          deltas.push(WsDeltaSchema.parse(envelope).delta);
          firstDeltaAt ??= performance.now();
        } else if (envelope.type === "conversation.item.input_audio_transcription.completed") completed = { text: WsCompletedSchema.parse(envelope).transcript, at: performance.now() };
      } catch (error) {
        failure = error instanceof Error ? error : new Error(String(error));
      }
      wake();
    };
    ws.onerror = () => {
      failure ??= new Error("realtime WebSocket error");
      wake();
    };
    ws.onclose = () => {
      if (!completed) failure ??= new Error("realtime WebSocket closed early");
      wake();
    };
    try {
      await until(() => seen.has("session.created"), 60_000, "session.created");
      ws.send(JSON.stringify({ type: "session.update", session: { audio: { input: { format: { type: "audio/pcm", rate: 16000 } } } } }));
      await until(() => seen.has("session.updated"), 10_000, "session.updated");
      startedAt = performance.now();
      for (let offset = 0, i = 0; offset < pcm.length; offset += chunkBytes, i++) {
        ws.send(JSON.stringify({ type: "input_audio_buffer.append", audio: Buffer.from(pcm.subarray(offset, offset + chunkBytes)).toString("base64") }));
        lastChunkAt = performance.now();
        const wait = startedAt + (i + 1) * chunkMs - performance.now();
        if (wait > 0) await sleep(wait);
      }
      lastChunkAt = performance.now();
      ws.send(JSON.stringify({ type: "input_audio_buffer.commit" }));
      await until(() => completed !== undefined, 60_000, "the completed transcript");
      const done = completed as unknown as { text: string; at: number };
      return {
        text: (done.text || deltas.join("")).trim(),
        firstDeltaSeconds: firstDeltaAt === undefined ? undefined : Math.max(0, (firstDeltaAt - startedAt) / 1000 - speechOnsetSeconds(pcm)),
        lagSeconds: Math.max(0, (done.at - lastChunkAt) / 1000),
        totalSeconds: (done.at - startedAt) / 1000,
      };
    } finally {
      ws.onclose = null;
      try {
        ws.close();
      } catch {}
    }
  }
}

/** Seconds until the first 10 ms frame of 16 kHz 16-bit PCM whose RMS is above 1% of full scale; 0 when none is. */
export function speechOnsetSeconds(pcm: Uint8Array): number {
  const frame = 160;
  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  for (let start = 0; start + frame * 2 <= pcm.byteLength; start += frame * 2) {
    let sum = 0;
    for (let i = 0; i < frame; i++) sum += view.getInt16(start + i * 2, true) ** 2;
    if (Math.sqrt(sum / frame) > 328) return start / 2 / 16000;
  }
  return 0;
}

function sparePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as net.AddressInfo).port;
      server.close(() => resolve(port));
    });
  });
}
