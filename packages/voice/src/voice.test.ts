import { writeFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { packageRouteProblems } from "@assistant/mcp-server";
import { loadVoiceConfig, type VoiceConfig } from "./config.js";
import { createToolPackage } from "./index.js";
import { createDoctorChecks } from "./doctor.js";
import { detectReplyLanguage } from "./language.js";
import { createVoiceRoutes } from "./routes.js";
import type { Run } from "./run.js";
import { createSynthesizer } from "./speak.js";
import { createTranscriber, VoiceError } from "./transcribe.js";

const config: VoiceConfig = { access: "admin", whisperCli: "whisper-cli", ffmpeg: "ffmpeg", model: "/m/model.bin", whisperServer: "whisper-server", voices: { en: "Samantha", ar: "Majed", tr: "Yelda" } };
const owner = { userId: "u1", role: "owner" } as const;
const admin = { userId: "u2", role: "admin" } as const;

/** A fake engine: ffmpeg and say write the files the real ones would; whisper writes its JSON. */
function fakeRun(opts: { language?: string; text?: string; wavBytes?: number; failFfmpeg?: boolean } = {}) {
  const calls: { command: string; args: readonly string[]; stdin?: string | undefined }[] = [];
  const run: Run = async (command, args, options) => {
    calls.push({ command, args, stdin: options?.stdin });
    if (command === "ffmpeg") {
      if (opts.failFfmpeg) throw new Error("bad input");
      await writeFile(args.at(-1) as string, new Uint8Array(opts.wavBytes ?? 100));
    } else if (command === "whisper-cli") {
      const base = args[args.indexOf("-of") + 1] as string;
      const text = opts.text ?? " hello there";
      await writeFile(`${base}.json`, JSON.stringify({ result: { language: opts.language ?? "en" }, transcription: [{ text, offsets: { from: 0, to: 1500 } }] }));
    }
    return { stdout: "", stderr: "" };
  };
  return { run, calls };
}

describe("reply language", () => {
  it("detects Arabic text as ar", () => expect(detectReplyLanguage("مرحبا، عندك اجتماع غدا")).toBe("ar"));
  it("detects Turkish-only letters as tr", () => expect(detectReplyLanguage("Yarın saat ikide toplantın var")).toBe("tr"));
  it("detects plain English as en", () => expect(detectReplyLanguage("You have a meeting tomorrow")).toBe("en"));
  it("keeps an English sentence with one Arabic name as en", () => expect(detectReplyLanguage("Your meeting with ماجد is at noon at the office")).toBe("en"));
});

describe("config", () => {
  const host = (env: Record<string, string>) => ({ env: (n: string) => env[n], dataDir: "/data" });
  it("config: voice access defaults to owner only", () => expect(loadVoiceConfig(host({})).access).toBe("owner"));
  it("config: VOICE_ACCESS=admin opens voice to other admins", () => expect(loadVoiceConfig(host({ VOICE_ACCESS: "admin" })).access).toBe("admin"));
  it("rejects a mistyped VOICE_ACCESS instead of opening access", () => expect(() => loadVoiceConfig(host({ VOICE_ACCESS: "owners" }))).toThrow());
  it("puts the default model under the data dir", () => expect(loadVoiceConfig(host({})).model).toBe("/data/models/ggml-large-v3-turbo.bin"));
});

describe("transcriber", () => {
  it("transcriber: returns text, detected language and duration from whisper's json", async () => {
    const { run, calls } = fakeRun({ language: "ar", text: " مرحبا " });
    const result = await createTranscriber(config, run)(new Uint8Array([1, 2, 3]));
    expect(result).toEqual({ text: "مرحبا", language: "ar", durationMs: 1500 });
    expect(calls.find((c) => c.command === "whisper-cli")?.args).toContain("auto");
  });
  it("transcriber: passes a language hint instead of auto", async () => {
    const { run, calls } = fakeRun({ language: "tr" });
    await createTranscriber(config, run)(new Uint8Array([1]), "tr");
    expect(calls.find((c) => c.command === "whisper-cli")?.args).toContain("tr");
  });
  it("transcriber: refuses a language other than en, ar, tr", async () => {
    await expect(createTranscriber(config, fakeRun({ language: "fr" }).run)(new Uint8Array([1]))).rejects.toMatchObject({ code: "unsupported_language" });
  });
  it("transcriber: refuses audio longer than 120 seconds", async () => {
    await expect(createTranscriber(config, fakeRun({ wavBytes: 4_000_000 }).run)(new Uint8Array([1]))).rejects.toMatchObject({ code: "too_long" });
  });
  it("transcriber: maps an ffmpeg failure to bad_audio", async () => {
    await expect(createTranscriber(config, fakeRun({ failFfmpeg: true }).run)(new Uint8Array([1]))).rejects.toMatchObject({ code: "bad_audio" });
  });
  it("transcriber: refuses a silent clip as no_speech", async () => {
    await expect(createTranscriber(config, fakeRun({ text: "  " }).run)(new Uint8Array([1]))).rejects.toBeInstanceOf(VoiceError);
  });
});

const SAY_LIST = [
  "Samantha            en_US    # Hello, my name is Samantha.",
  "Majed               ar_001   # مرحبا، اسمي ماجد.",
  "Yelda               tr_TR    # Merhaba, benim adım Yelda.",
  "",
].join("\n");

describe("synthesizer", () => {
  const speakFake = () => {
    const calls: { command: string; args: readonly string[]; stdin?: string | undefined }[] = [];
    const run: Run = async (command, args, options) => {
      calls.push({ command, args, stdin: options?.stdin });
      if (command === "ffmpeg") await writeFile(args.at(-1) as string, new Uint8Array([9, 9]));
      if (command === "say" && args[1] === "?") return { stdout: SAY_LIST, stderr: "" };
      return { stdout: "", stderr: "" };
    };
    return { run, calls };
  };
  it("synthesizer: speaks Arabic with Majed, Turkish with Yelda, English with Samantha", async () => {
    for (const [text, voice] of [["مرحبا بك", "Majed"], ["Günaydın, nasılsın", "Yelda"], ["Good morning", "Samantha"]] as const) {
      const { run, calls } = speakFake();
      await createSynthesizer(config, run)(text);
      expect(calls.find((c) => c.args.includes("-o"))?.args[1]).toBe(voice);
    }
  });
  it("synthesizer: sends the reply text on stdin, never as an argument", async () => {
    const { run, calls } = speakFake();
    await createSynthesizer(config, run)("-v Zarvox; rm -rf");
    const render = calls.find((c) => c.args.includes("-o"));
    expect(render?.stdin).toBe("-v Zarvox; rm -rf");
    expect(render?.args.join(" ")).not.toContain("Zarvox");
  });
});

describe("voice routes", () => {
  const engines = {
    transcribe: async () => ({ text: "hi", language: "en" as const, durationMs: 10 }),
    speak: async () => ({ audio: new Uint8Array([1, 2]), language: "tr" as const }),
  };
  const routes = (access: "admin" | "owner") => Object.fromEntries(createVoiceRoutes({ access }, engines).map((r) => [r.path, r]));
  const audio = (type = "audio/m4a", url = "http://x/v1/voice/transcribe") => new Request(url, { method: "POST", headers: { "content-type": type }, body: new Uint8Array([1, 2, 3]) });
  const speak = (body: unknown) => new Request("http://x/v1/voice/speak", { method: "POST", body: JSON.stringify(body) });

  it("transcribe route: returns the transcript shape", async () => {
    const res = await routes("admin")["/v1/voice/transcribe"]!.handle(audio(), owner);
    expect(await res.json()).toEqual({ text: "hi", language: "en", durationMs: 10 });
  });
  it("transcribe route: refuses a non-audio content type with 415", async () => {
    expect((await routes("admin")["/v1/voice/transcribe"]!.handle(audio("text/plain"), owner)).status).toBe(415);
  });
  it("transcribe route: refuses an unknown language hint with 422", async () => {
    expect((await routes("admin")["/v1/voice/transcribe"]!.handle(audio("audio/m4a", "http://x/v1/voice/transcribe?language=fr"), owner)).status).toBe(422);
  });
  it("transcribe route: refuses an upload over 10 MB with 413", async () => {
    const big = new Request("http://x/v1/voice/transcribe", { method: "POST", headers: { "content-type": "audio/wav", "content-length": String(11 * 1024 * 1024) }, body: new Uint8Array([1]) });
    expect((await routes("admin")["/v1/voice/transcribe"]!.handle(big, owner)).status).toBe(413);
  });
  it("speak route: returns audio/mp4 with the X-Voice-Language header", async () => {
    const res = await routes("admin")["/v1/voice/speak"]!.handle(speak({ text: "Merhaba" }), owner);
    expect(res.headers.get("content-type")).toBe("audio/mp4");
    expect(res.headers.get("x-voice-language")).toBe("tr");
  });
  it("speak route: rejects empty and over-long text with 400", async () => {
    const r = routes("admin")["/v1/voice/speak"]!;
    expect((await r.handle(speak({ text: "" }), owner)).status).toBe(400);
    expect((await r.handle(speak({ text: "a".repeat(2001) }), owner)).status).toBe(400);
  });
  it("voice access: admin mode lets another admin in", async () => {
    expect((await routes("admin")["/v1/voice/speak"]!.handle(speak({ text: "hi" }), admin)).status).toBe(200);
  });
  it("voice access: owner mode refuses another admin on both endpoints", async () => {
    const r = routes("owner");
    expect((await r["/v1/voice/speak"]!.handle(speak({ text: "hi" }), admin)).status).toBe(403);
    expect((await r["/v1/voice/transcribe"]!.handle(audio(), admin)).status).toBe(403);
  });
});

describe("doctor", () => {
  it("doctor: reports missing whisper-cli with the brew fix", async () => {
    const run: Run = async () => { throw Object.assign(new Error("nope"), { code: "ENOENT" }); };
    const whisper = createDoctorChecks(config, run).find((c) => c.name === "whisper");
    expect(await whisper!.run()).toMatchObject({ status: "fail", fix: "run: brew install whisper-cpp" });
  });
  it("doctor: reports a missing voice by name", async () => {
    const run: Run = async () => ({ stdout: "Samantha            en_US    # Hi\nMajed               ar_001   # Hi\n", stderr: "" });
    const voices = createDoctorChecks(config, run).find((c) => c.name === "macos voices")!;
    expect(await voices.run()).toMatchObject({ status: "fail", detail: "not downloaded: Yelda" });
  });
  it("doctor: a helper that is not built fails with the build command as the fix", async () => {
    const run: Run = async () => { throw Object.assign(new Error("nope"), { code: "ENOENT" }); };
    const helper = createDoctorChecks(config, run, "/nowhere/push-to-talk").find((c) => c.name === "push-to-talk helper")!;
    expect(await helper.run()).toMatchObject({ status: "fail", detail: "the Mac hotkey helper is not built", fix: "run: packages/voice/helper/build.sh" });
  });
  it("doctor: a built helper is asked to run its self-test, and passing it is ok", async () => {
    const calls: Array<[string, readonly string[]]> = [];
    const run: Run = async (command, args) => { calls.push([command, args]); return { stdout: "self-test: all checks passed", stderr: "" }; };
    const helper = createDoctorChecks(config, run, "/built/push-to-talk").find((c) => c.name === "push-to-talk helper")!;
    expect(await helper.run()).toMatchObject({ status: "ok" });
    expect(calls).toEqual([["/built/push-to-talk", ["--self-test"]]]);
  });
  it("doctor: a helper whose self-test fails is reported, not passed", async () => {
    const run: Run = async () => { throw Object.assign(new Error("exit 1"), { code: 1 }); };
    const helper = createDoctorChecks(config, run, "/built/push-to-talk").find((c) => c.name === "push-to-talk helper")!;
    expect(await helper.run()).toMatchObject({ status: "fail", detail: "the Mac hotkey helper failed its self-test" });
  });
});

describe("voice package", () => {
  const host = { env: () => undefined, dataDir: "/data" } as never;
  it("voice package: its routes pass the brain's route path rules", async () => {
    const pkg = await createToolPackage(host);
    expect(packageRouteProblems(pkg)).toEqual([]);
    expect(pkg.routes?.map((r) => r.path)).toEqual(["/v1/voice/transcribe", "/v1/voice/speak", "/v1/voice/timings", "/v1/voice/live/token"]);
  });
});
