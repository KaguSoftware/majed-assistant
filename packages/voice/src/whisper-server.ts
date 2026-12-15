import { spawn, type ChildProcess } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { z } from "zod";
import { sanitizePrompt } from "./whisper-prompt.js";

/** Something that turns a WAV file into whisper's JSON result and stays loaded between calls. */
export interface WhisperEngine {
  /** Language is a code like "en", or "auto". Throws if the engine is not usable, so the caller can fall back. */
  infer(wavPath: string, language: string, prompt?: string): Promise<{ language: string; text: string; durationMs: number }>;
  close(): void;
}

const VerboseJsonSchema = z
  .object({
    language: z.string().optional(),
    text: z.string().optional(),
    segments: z.array(z.object({ text: z.string(), end: z.number().optional() })).optional(),
  })
  .refine((body) => body.text !== undefined || body.segments !== undefined, "not a whisper result");

/** A port the OS says is free right now. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() => (address && typeof address === "object" ? resolve(address.port) : reject(new Error("no port"))));
    });
  });
}

const LANGUAGE_NAMES: Record<string, string> = { english: "en", arabic: "ar", turkish: "tr" };

export interface WhisperServerDeps {
  spawn?: (command: string, args: string[]) => ChildProcess;
  fetch?: typeof fetch;
  readFile?: (path: string) => Promise<Uint8Array>;
  /** How long to wait for the model to load on first use. */
  startupMs?: number;
  /** Picks a free port for the server. The default asks the OS, so it never lands on a port another service (such as the brain's MCP server) holds. */
  pickPort?: () => Promise<number>;
  /** How long one question may take on the server before whisper-cli takes over. The same 120 s the command line gets. */
  inferenceMs?: number;
}

/**
 * whisper.cpp's own server, started on first use on 127.0.0.1 and kept running so the large model is loaded
 * once instead of at every question. If it cannot start, `infer` throws and the caller uses the command line.
 */
export function createWhisperServer(command: string, model: string, deps: WhisperServerDeps = {}): WhisperEngine {
  const doSpawn = deps.spawn ?? ((cmd, args) => spawn(cmd, args, { stdio: "ignore" }));
  const doFetch = deps.fetch ?? fetch;
  const read = deps.readFile ?? ((path: string) => readFile(path));
  const pickPort = deps.pickPort ?? freePort;
  const startupMs = deps.startupMs ?? 60_000;
  const inferenceMs = deps.inferenceMs ?? 120_000;
  let base = "";
  let child: ChildProcess | undefined;
  let ready: Promise<void> | undefined;
  let broken = false;
  /** After a failed start, the command line is used for a minute instead of waiting for the server again at every question. */
  let failedAt = 0;

  const reset = () => {
    child = undefined;
    ready = undefined;
  };

  async function start(): Promise<void> {
    const port = await pickPort();
    base = `http://127.0.0.1:${port}`;
    const process_ = doSpawn(command, ["-m", model, "--host", "127.0.0.1", "--port", String(port)]);
    child = process_;
    let exited = false;
    process_.once("error", () => {
      exited = true;
      broken = true;
    });
    process_.once("exit", () => {
      exited = true;
      reset();
    });
    const deadline = Date.now() + startupMs;
    while (Date.now() < deadline) {
      if (exited) throw new Error("whisper-server stopped while starting");
      try {
        // whisper-server answers 200 on its index page once the model is loaded. Anything else on this port
        // (a 404 from another service, a 500 while loading) is not ready, and is never sent audio.
        const response = await doFetch(`${base}/`, { method: "GET" });
        if (response.status === 200) return;
      } catch {
        // Nothing is listening yet.
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    process_.kill();
    reset();
    throw new Error("whisper-server did not start in time");
  }

  return {
    async infer(wavPath, language, prompt) {
      if (broken) throw new Error("whisper-server is not installed");
      if (failedAt && Date.now() - failedAt < 60_000) throw new Error("whisper-server failed to start a moment ago");
      ready ??= start().catch((error) => {
        failedAt = Date.now();
        reset();
        throw error;
      });
      await ready;
      const form = new FormData();
      form.set("file", new Blob([await read(wavPath)], { type: "audio/wav" }), "in.wav");
      form.set("response_format", "verbose_json");
      form.set("language", language);
      form.set("temperature", "0.0");
      // Accepted limit: a clip over 30 s is cut into windows and later ones lose the glossary.
      // A plain form field: never part of a command line or URL. Absent when there is no prompt, so the request is unchanged.
      const clean = sanitizePrompt(prompt);
      if (clean) form.set("prompt", clean);
      const signal = AbortSignal.timeout(inferenceMs);
      let body: unknown;
      try {
        const response = await doFetch(`${base}/inference`, { method: "POST", body: form, signal });
        if (!response.ok) throw new Error(`whisper-server answered ${response.status}`);
        body = await response.json();
      } catch (error) {
        if (signal.aborted) {
          // A server that takes this long is stuck: stop it, and use the command line for a minute, as after a failed start.
          child?.kill();
          reset();
          failedAt = Date.now();
          throw new Error("whisper-server did not answer in time");
        }
        throw error;
      }
      const parsed = VerboseJsonSchema.safeParse(body);
      if (!parsed.success) throw new Error("whisper-server returned something unexpected");
      const name = (parsed.data.language ?? language).toLowerCase();
      const text = (parsed.data.text ?? parsed.data.segments?.map((s) => s.text).join(" ") ?? "").replace(/\s+/g, " ").trim();
      const end = parsed.data.segments?.at(-1)?.end ?? 0;
      return { language: LANGUAGE_NAMES[name] ?? name, text, durationMs: Math.round(end * 1000) };
    },
    close() {
      child?.kill();
      reset();
    },
  };
}
