import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runBakeoff } from "../src/harness.ts";
import { MlxServer, killMlxServersNow, mlxAvailable, type MlxSettings } from "../src/runners/mlx-server.ts";
import { cohereRunner } from "../src/runners/cohere.ts";
import { nemotronRunner, nemotronStreamRunner } from "../src/runners/nemotron.ts";
import { parseCliJson, qwen3Runner, qwen3VocabRunner, qwenGenKwargs } from "../src/runners/qwen3.ts";
import { UnavailableError, type Runner } from "../src/runners/types.ts";
import { cleanVocabularyTerm, type VocabularyTerm } from "../src/vocabulary.ts";
import { wavSeconds } from "../src/wav.ts";

const FAKE = join(import.meta.dirname, "fixtures", "fake-mlx-server.mjs");
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const term = (t: string): VocabularyTerm => ({ term: t, spoken: [], heardAs: [], source: "terms", priority: 100 });

/** A venv folder whose mlx_audio.server is the fake server and whose model cache check always passes. */
async function fakeVenv() {
  const venv = await mkdtemp(join(tmpdir(), "fake-venv-"));
  await import("node:fs/promises").then((fs) => fs.mkdir(join(venv, "bin")));
  const bin = join(venv, "bin", "mlx_audio.server");
  await writeFile(bin, `#!/bin/sh\nexec "${process.execPath}" "${FAKE}" "$@"\n`);
  await chmod(bin, 0o755);
  const settings: MlxSettings = { venv, exists: () => true, startTimeoutMs: 15_000 };
  return { venv, settings };
}

/** 0.5 s of silence as a 16 kHz mono 16-bit WAV. */
function silentWav(seconds = 0.5): Buffer {
  const data = Buffer.alloc(16000 * 2 * seconds);
  const h = Buffer.alloc(44);
  h.write("RIFF", 0); h.writeUInt32LE(36 + data.length, 4); h.write("WAVEfmt ", 8); h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(16000, 24); h.writeUInt32LE(32000, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write("data", 36); h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
  killMlxServersNow();
});

async function setup() {
  const { venv, settings } = await fakeVenv();
  const server = new MlxServer(settings, 320);
  cleanup.push(() => server.stop(), () => rm(venv, { recursive: true, force: true }));
  const wav = join(venv, "clip.wav");
  await writeFile(wav, silentWav());
  return { settings, server, wav, venv };
}

describe("mlx server", () => {
  it("mlx server: starts on 127.0.0.1 only, offline, with the 320 ms delay flag, and stops with no process left", async () => {
    const { server } = await setup();
    const base = await server.start();
    expect(base).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(await (await fetch(`${base}/args`)).json()).toEqual({ host: "127.0.0.1", delay: "320", hfOffline: "1" });
    const pid = (server as unknown as { child: { pid: number } }).child.pid;
    expect(alive(pid)).toBe(true);
    await server.stop();
    await server.stop();
    expect(alive(pid)).toBe(false);
  }, 30_000);
  it("mlx server: killMlxServersNow (the exit and Ctrl-C handler) leaves no server running", async () => {
    const { server } = await setup();
    await server.start();
    const pid = (server as unknown as { child: { pid: number } }).child.pid;
    killMlxServersNow();
    for (let i = 0; i < 40 && alive(pid); i++) await sleep(50);
    expect(alive(pid)).toBe(false);
  }, 30_000);
  it("mlx server: transcription sends model, language and json format, and parses the response", async () => {
    const { server, wav } = await setup();
    expect(await server.transcribe("mlx-community/x", "Turkish", wav)).toEqual({ text: "mlx-community/x|Turkish|json", retried: false });
  }, 30_000);
  it("mlx server: one 500 is retried, an unexpected response shape is an error", async () => {
    const { server, wav } = await setup();
    expect(await server.transcribe("flaky", "en", wav)).toEqual({ text: "flaky|en|json", retried: true });
    await expect(server.transcribe("bad", "en", wav)).rejects.toThrow();
  }, 30_000);
  it("mlx server: streaming declares 16 kHz, sends 100 ms chunks paced at real time and reports first text and lag", async () => {
    const { server, wav } = await setup();
    const started = performance.now();
    const r = await server.stream("mlx-community/nem", wav);
    const elapsed = (performance.now() - started) / 1000;
    expect(r.text).toBe("hello rate=16000 chunks=5 bytes=16000 model=mlx-community/nem");
    expect(elapsed).toBeGreaterThan(0.4);
    expect(r.firstDeltaSeconds).toBeGreaterThan(0.3);
    expect(r.lagSeconds).toBeGreaterThanOrEqual(0.02);
    expect(r.lagSeconds).toBeLessThan(2);
  }, 30_000);
  it("mlx server: a server that cannot start makes the engine unavailable and the harness still shuts down", async () => {
    const venv = await mkdtemp(join(tmpdir(), "fake-venv-"));
    cleanup.push(() => rm(venv, { recursive: true, force: true }));
    await import("node:fs/promises").then((fs) => fs.mkdir(join(venv, "bin")));
    await writeFile(join(venv, "bin", "mlx_audio.server"), "#!/bin/sh\necho boom >&2\nexit 3\n");
    await chmod(join(venv, "bin", "mlx_audio.server"), 0o755);
    const settings: MlxSettings = { venv, exists: () => true, startTimeoutMs: 5000 };
    const server = new MlxServer(settings);
    let shutdowns = 0;
    const clip = { id: "s01", path: "/x.wav", durationSeconds: 1, sentence: { id: "s01", lang: "en" as const, category: "short" as const, text: "hi", terms: [] } };
    const out = await runBakeoff({ runners: [qwen3Runner(settings, server)], clips: [clip], vocabulary: [], shutdown: async () => { shutdowns++; await server.stop(); } });
    expect(out.engines[0]?.availability).toMatchObject({ ok: false, reason: expect.stringMatching(/could not start.*exited while starting/) });
    expect(shutdowns).toBe(1);
  }, 30_000);
  it("harness: shutdown runs even when a runner throws something unexpected", async () => {
    const boom: Runner = { id: "b", label: "b", available: async () => { throw new Error("explode"); }, transcribe: async () => ({ text: "", seconds: 0 }) };
    let shutdowns = 0;
    const clip = { id: "s01", path: "/x.wav", durationSeconds: 1, sentence: { id: "s01", lang: "en" as const, category: "short" as const, text: "hi", terms: [] } };
    await expect(runBakeoff({ runners: [boom], clips: [clip], vocabulary: [], shutdown: async () => void shutdowns++ })).rejects.toThrow("explode");
    expect(shutdowns).toBe(1);
  });
});

describe("mlx runners", () => {
  it("availability: a missing command or an undownloaded model is unavailable, never a download", () => {
    expect(mlxAvailable({ venv: "/v", exists: () => false }, "a/b", "server")).toMatchObject({ ok: false, reason: expect.stringContaining("mlx_audio.server not found") });
    expect(mlxAvailable({ venv: "/v", exists: (p) => p.endsWith("mlx_audio.server"), hubCache: "/hub" }, "a/b", "server")).toMatchObject({ ok: false, reason: expect.stringContaining("not downloaded") });
    expect(mlxAvailable({ venv: "/v", exists: () => true }, "a/b", "cli")).toEqual({ ok: true });
  });
  it("qwen3, nemotron and cohere: warm server runners send the right language form", async () => {
    const { settings, server, wav } = await setup();
    const clip = { id: "s01", path: wav, durationSeconds: 0.5 };
    expect((await qwen3Runner(settings, server).transcribe(clip, { lang: "ar" })).text).toBe("mlx-community/Qwen3-ASR-1.7B-8bit|Arabic|json");
    expect((await nemotronRunner(settings, server).transcribe(clip, { lang: "tr" })).text).toBe("mlx-community/nemotron-3.5-asr-streaming-0.6b-8bit|tr|json");
    expect((await cohereRunner(settings, server).transcribe(clip, { lang: "ar" })).text).toBe("mlx-community/cohere-transcribe-2.0-8bit|ar|json");
  }, 30_000);
  it("cohere: Turkish is unavailable, not an empty score", async () => {
    const { settings, server, wav } = await setup();
    await expect(cohereRunner(settings, server).transcribe({ id: "s", path: wav, durationSeconds: 1 }, { lang: "tr" })).rejects.toBeInstanceOf(UnavailableError);
  });
  it("nemotron-stream: reports the lag and time to first text with the transcript, language auto", async () => {
    const { settings, server, wav } = await setup();
    const r = nemotronStreamRunner(settings, server);
    expect(r.speedComparable).toBe(false);
    const out = await r.transcribe({ id: "s", path: wav, durationSeconds: 0.5 }, { lang: "tr" });
    expect(out.text).toContain("hello rate=16000");
    expect(out.lagSeconds).toBeDefined();
    expect(out.firstDeltaSeconds).toBeDefined();
  }, 30_000);
  it("qwen3 +vocab: gen-kwargs is one JSON argv element with a hotwords list, offline env, cold timing not comparable", async () => {
    const calls: { args: readonly string[]; env?: Record<string, string> }[] = [];
    const exec = async (_f: string, args: readonly string[], _t?: number, env?: Record<string, string>) => {
      calls.push({ args, ...(env ? { env } : {}) });
      return { stdout: '{"text": " Open the PR. ", "segments": []}', stderr: "log" };
    };
    const r = qwen3VocabRunner({ venv: "/v", exists: () => true }, "hotwords", { exec });
    const out = await r.transcribe({ id: "s", path: "/c.wav", durationSeconds: 1 }, { lang: "tr", vocabulary: [term("Kagu OS"), term("GitHub")] });
    expect(out.text).toBe("Open the PR.");
    const args = calls[0]!.args;
    expect(args.slice(0, 2)).toEqual(["--model", "mlx-community/Qwen3-ASR-1.7B-8bit"]);
    expect(args[args.indexOf("--language") + 1]).toBe("Turkish");
    expect(args[args.indexOf("--gen-kwargs") + 1]).toBe('{"hotwords":["Kagu OS","GitHub"]}');
    expect(args).not.toContain("--context");
    expect(calls[0]!.env).toEqual({ HF_HUB_OFFLINE: "1" });
    expect(r.speedComparable).toBe(false);
    expect(r.usesVocabulary).toBe(true);
  });
  it("qwen3 +vocab-prompt: the list goes in system_prompt as one comma string", () => {
    expect(JSON.parse(qwenGenKwargs("system_prompt", ["Kagu OS", "GitHub"]))).toEqual({ system_prompt: "Kagu OS, GitHub" });
  });
  it("vocabulary terms are untrusted: control characters are removed and each term is cut at 60 characters", () => {
    expect(cleanVocabularyTerm("Kagu\u0000 \nOS\u001b[31m")).toBe("Kagu OS [31m");
    expect(cleanVocabularyTerm("x".repeat(100))).toHaveLength(60);
    expect(JSON.parse(qwenGenKwargs("hotwords", ["ok", "\u0007\u0007", "a".repeat(80)])).hotwords).toEqual(["ok", "a".repeat(60)]);
  });
  it("cli output: the JSON result is read from stdout, a missing one is an error", () => {
    expect(parseCliJson('{"text":"hi","segments":[]}')).toBe("hi");
    expect(parseCliJson('loading\n{"text":"late"}')).toBe("late");
    expect(() => parseCliJson("garbage")).toThrow(/no JSON result/);
  });
  it("test helper: the silent clip is a valid half second WAV", () => expect(wavSeconds(silentWav())).toBe(0.5));
});
