import { EventEmitter } from "node:events";
import { writeFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { loadVoiceConfig, type VoiceConfig } from "./config.js";
import { createDoctorChecks, parseRecognisers } from "./doctor.js";
import { createVoiceRoutes } from "./routes.js";
import type { Run } from "./run.js";
import { createSynthesizer } from "./speak.js";
import { StepTimer, TimingsRequestSchema, logTimings } from "./timing.js";
import { createTranscriber } from "./transcribe.js";
import { baseVoiceName, parseSayVoices, resolveVoice } from "./voices.js";
import { createWhisperServer, type WhisperEngine } from "./whisper-server.js";

const config: VoiceConfig = { access: "owner", whisperCli: "whisper-cli", ffmpeg: "ffmpeg", model: "/m/model.bin", whisperServer: "whisper-server", voices: { en: "Ava", ar: "Majed", tr: "Yelda" } };
const owner = { userId: "u1", role: "owner" } as const;

const LIST = [
  "Ava                 en_US    # Hello, my name is Ava.",
  "Ava (Enhanced)      en_US    # Hello, my name is Ava.",
  "Ava (Premium)       en_US    # Hello, my name is Ava.",
  "Majed               ar_001   # Hello.",
  "Majed (Enhanced)    ar_001   # Hello.",
  "Yelda               tr_TR    # Hello.",
  "Eddy (English (US))  en_US    # Hello.",
  "Eddy (English (UK)) en_GB    # Hello.",
  "Flo (German (Germany)) de_DE    # Hallo.",
  "",
].join("\n");

const JAMIE_LIST = [
  "Jamie               en_GB    # Hello! My name is Jamie.",
  "Jamie (Enhanced)    en_GB    # Hello! My name is Jamie.",
  "Jamie (Premium)     en_GB    # Hello! My name is Jamie.",
  "Majed               ar_001   # Hi.",
  "Yelda               tr_TR    # Hi.",
  "",
].join("\n");

describe("voices", () => {
  it("voices: Jamie premium beats enhanced and compact, whatever order say lists them in", () => {
    const reversed = parseSayVoices(JAMIE_LIST).reverse();
    expect(resolveVoice(reversed, "Jamie")?.name).toBe("Jamie (Premium)");
    expect(resolveVoice(reversed, "Jamie")?.locale).toBe("en_GB");
  });
  it("config: the English voice defaults to Jamie", () => expect(loadVoiceConfig({ env: () => undefined, dataDir: "/d" }).voices.en).toBe("Jamie"));
  it("doctor: finds Jamie (Premium) for English and warns only about the Arabic and Turkish voices", async () => {
    const run: Run = async () => ({ stdout: JAMIE_LIST, stderr: "" });
    const defaults = loadVoiceConfig({ env: () => undefined, dataDir: "/d" });
    const result = await createDoctorChecks(defaults, run).find((c) => c.name === "macos voices")!.run();
    expect(result.status).toBe("skip");
    expect(result.detail).toContain("Majed (basic)");
    expect(result.detail).not.toContain("Jamie");
  });
  it("voices: reads quality and base name from say -v ? lines, including names with brackets", () => {
    const voices = parseSayVoices(LIST);
    expect(voices.map((v) => [v.name, v.base, v.quality])).toEqual([
      ["Ava", "Ava", "basic"],
      ["Ava (Enhanced)", "Ava", "enhanced"],
      ["Ava (Premium)", "Ava", "premium"],
      ["Majed", "Majed", "basic"],
      ["Majed (Enhanced)", "Majed", "enhanced"],
      ["Yelda", "Yelda", "basic"],
      ["Eddy (English (US))", "Eddy (English (US))", "basic"],
      ["Eddy (English (UK))", "Eddy (English (UK))", "basic"],
      ["Flo (German (Germany))", "Flo (German (Germany))", "basic"],
    ]);
  });
  it("voices: prefers Premium, then Enhanced, then the basic voice", () => {
    const installed = parseSayVoices(LIST);
    expect(resolveVoice(installed, "Ava")?.name).toBe("Ava (Premium)");
    expect(resolveVoice(installed, "Majed")?.name).toBe("Majed (Enhanced)");
    expect(resolveVoice(installed, "Yelda")?.name).toBe("Yelda");
  });
  it("voices: a setting that names a quality still finds the best installed version of that voice", () => {
    expect(resolveVoice(parseSayVoices(LIST), "ava (enhanced)")?.name).toBe("Ava (Premium)");
    expect(baseVoiceName("Ava (Premium)")).toBe("Ava");
  });
  it("voices: a voice that is not installed resolves to nothing", () => expect(resolveVoice(parseSayVoices(LIST), "Zoe")).toBeUndefined());
  it("config: VOICE_EN, VOICE_AR and VOICE_TR choose the voices, with Jamie, Majed and Yelda as defaults", () => {
    const host = (env: Record<string, string>) => ({ env: (n: string) => env[n], dataDir: "/d" });
    expect(loadVoiceConfig(host({})).voices).toEqual({ en: "Jamie", ar: "Majed", tr: "Yelda" });
    expect(loadVoiceConfig(host({ VOICE_EN: "Zoe", VOICE_TR: "Cem" })).voices).toEqual({ en: "Zoe", ar: "Majed", tr: "Cem" });
  });
});

describe("synthesizer voice choice", () => {
  const fake = (list: string) => {
    const calls: { command: string; args: readonly string[] }[] = [];
    const run: Run = async (command, args) => {
      calls.push({ command, args });
      if (command === "say" && args[1] === "?") return { stdout: list, stderr: "" };
      if (command === "ffmpeg") await writeFile(args.at(-1) as string, new Uint8Array([1]));
      return { stdout: "", stderr: "" };
    };
    return { run, calls };
  };
  const render = (calls: { args: readonly string[] }[]) => calls.find((c) => c.args.includes("-o"))!.args;

  it("synthesizer: says the phone reply with the Premium version of the chosen voice", async () => {
    const { run, calls } = fake(LIST);
    await createSynthesizer(config, run)("Good morning");
    expect(render(calls).slice(0, 2)).toEqual(["-v", "Ava (Premium)"]);
  });
  it("synthesizer: falls back to Enhanced when Premium is not downloaded", async () => {
    const { run, calls } = fake(LIST);
    await createSynthesizer(config, run)("مرحبا بك");
    expect(render(calls).slice(0, 2)).toEqual(["-v", "Majed (Enhanced)"]);
  });
  it("synthesizer: speaks with Samantha when the chosen English voice is not installed at all", async () => {
    const { run, calls } = fake("Samantha            en_US    # Hi\n");
    await createSynthesizer(config, run)("Good morning");
    expect(render(calls).slice(0, 2)).toEqual(["-v", "Samantha"]);
  });
  it("synthesizer: uses the system voice instead of failing when neither the chosen nor the fallback voice is installed", async () => {
    const { run, calls } = fake("Fred                en_US    # Hi\n");
    await createSynthesizer(config, run)("Good morning");
    expect(render(calls)).not.toContain("-v");
  });
  it("synthesizer: English defaults to Jamie, and her Premium version wins over Enhanced and the basic one", async () => {
    const { run, calls } = fake(JAMIE_LIST);
    const defaults = loadVoiceConfig({ env: () => undefined, dataDir: "/d" });
    await createSynthesizer(defaults, run)("Good morning");
    expect(render(calls).slice(0, 2)).toEqual(["-v", "Jamie (Premium)"]);
  });
  it("synthesizer: reads the installed voices once a minute, not for every reply", async () => {
    const { run, calls } = fake(LIST);
    let clock = 0;
    const speak = createSynthesizer(config, run, () => clock);
    await speak("one");
    await speak("two");
    clock = 61_000;
    await speak("three");
    expect(calls.filter((c) => c.command === "say" && c.args[1] === "?")).toHaveLength(2);
  });
  it("synthesizer: reports say and encode timings", async () => {
    const { run } = fake(LIST);
    const timer = new StepTimer();
    await createSynthesizer(config, run)("Good morning", undefined, timer);
    expect(Object.keys(timer.steps()).sort()).toEqual(["encode", "say"]);
  });
});

describe("doctor: voices", () => {
  const check = async (list: string, voices = config.voices) => {
    const run: Run = async () => ({ stdout: list, stderr: "" });
    return createDoctorChecks({ ...config, voices }, run).find((c) => c.name === "macos voices")!.run();
  };
  it("doctor: warns, with where to download, when the chosen voice has no Premium version", async () => {
    const result = await check(LIST);
    expect(result.status).toBe("skip");
    expect(result.detail).toMatch(/^WARNING: .*Majed \(enhanced\), Yelda \(basic\)/);
    expect(result.fix).toContain("Spoken Content > System voice > Manage Voices");
  });
  it("doctor: fails when the chosen voice is not downloaded at all", async () => {
    const result = await check(LIST, { en: "Zoe", ar: "Majed", tr: "Yelda" });
    expect(result).toMatchObject({ status: "fail", detail: "not downloaded: Zoe" });
    expect(result.fix).toContain("Manage Voices");
  });
  it("doctor: is ok when every chosen voice is Premium", async () => {
    const list = `${LIST}Majed (Premium)    ar_001   # Hi\nYelda (Premium)   tr_TR   # Hi\n`;
    expect(await check(list)).toMatchObject({ status: "ok" });
  });
  it("doctor: warns, not fails, when whisper-server is missing, since whisper-cli still works", async () => {
    const run: Run = async () => { throw Object.assign(new Error("nope"), { code: "ENOENT" }); };
    const result = await createDoctorChecks(config, run).find((c) => c.name === "whisper server")!.run();
    expect(result.status).toBe("skip");
  });
});

describe("timings", () => {
  it("timings: a step timer records each step in milliseconds", async () => {
    let now = 0;
    const timer = new StepTimer(() => now);
    await timer.time("convert", async () => { now += 120; });
    await timer.time("whisper", async () => { now += 1800; });
    expect(timer.steps()).toEqual({ convert: 120, whisper: 1800 });
  });
  it("timings: a step that throws is still timed", async () => {
    let now = 0;
    const timer = new StepTimer(() => now);
    await expect(timer.time("whisper", async () => { now += 5; throw new Error("x"); })).rejects.toThrow();
    expect(timer.steps()).toEqual({ whisper: 5 });
  });
  it("timings: the log line has step names and numbers only", () => {
    const lines: { message: string; meta?: Record<string, unknown> }[] = [];
    logTimings({ info: (message, meta) => lines.push({ message, ...(meta ? { meta } : {}) }) }, "mac", { record: 3200, apple: 150, brain_first_token: 900 });
    expect(lines[0]?.message).toBe("voice timings (mac): record 3200ms, apple 150ms, brain_first_token 900ms");
    expect(lines[0]?.meta?.total).toBe(4250);
  });
  it("timings: a well-formed step name that is not one of the known steps is refused", () => {
    expect(TimingsRequestSchema.safeParse({ source: "mac", steps: { call_mom_at_six: 5 } }).success).toBe(false);
    expect(TimingsRequestSchema.safeParse({ source: "mac", steps: { record: 5, brain_first_token: 9, speech_first: 3, whisper: 1 } }).success).toBe(true);
  });
  it("timings: a report with text in a step name or a string value is refused", () => {
    expect(TimingsRequestSchema.safeParse({ source: "mac", steps: { "what is in my inbox": 5 } }).success).toBe(false);
    expect(TimingsRequestSchema.safeParse({ source: "mac", steps: { apple: "hello there" } }).success).toBe(false);
    expect(TimingsRequestSchema.safeParse({ source: "mac", engine: "apple", steps: { apple: 150 } }).success).toBe(true);
  });

  const logged = () => {
    const lines: string[] = [];
    return { lines, log: { info: (message: string) => void lines.push(message) } };
  };
  it("timings route: the Mac helper's report is logged, and a bad report is a 400", async () => {
    const { lines, log } = logged();
    const routes = createVoiceRoutes(config, { transcribe: async () => { throw new Error("unused"); }, speak: async () => { throw new Error("unused"); } }, log);
    const route = routes.find((r) => r.path === "/v1/voice/timings")!;
    const body = (value: unknown) => new Request("http://x/v1/voice/timings", { method: "POST", body: JSON.stringify(value) });
    expect((await route.handle(body({ source: "mac", engine: "apple", steps: { apple: 120, brain_first_token: 800 } }), owner)).status).toBe(200);
    expect(lines).toEqual(["voice timings (mac): apple 120ms, brain_first_token 800ms"]);
    expect((await route.handle(body({ source: "mac", steps: { text: "secret" } }), owner)).status).toBe(400);
    expect(lines).toHaveLength(1);
  });
  it("timings route: the phone transcribe path logs convert and whisper timings but not the transcript", async () => {
    const { lines, log } = logged();
    const run: Run = async (command, args) => {
      if (command === "ffmpeg") await writeFile(args.at(-1) as string, new Uint8Array(100));
      if (command === "whisper-cli") await writeFile(`${args[args.indexOf("-of") + 1]}.json`, JSON.stringify({ result: { language: "en" }, transcription: [{ text: "my private message" }] }));
      return { stdout: "", stderr: "" };
    };
    const routes = createVoiceRoutes(config, { transcribe: createTranscriber(config, run), speak: async () => { throw new Error("unused"); } }, log);
    const response = await routes[0]!.handle(new Request("http://x/v1/voice/transcribe", { method: "POST", headers: { "content-type": "audio/m4a" }, body: new Uint8Array([1, 2]) }), owner);
    expect(response.status).toBe(200);
    expect(lines[0]).toMatch(/^voice timings \(phone transcribe\): convert \d+ms, whisper \d+ms, total \d+ms$/);
    expect(lines.join(" ")).not.toContain("private");
  });
});

describe("whisper backup stays loaded", () => {
  const wavRun: Run = async (command, args) => {
    if (command === "ffmpeg") await writeFile(args.at(-1) as string, new Uint8Array(100));
    return { stdout: "", stderr: "" };
  };
  it("transcriber: uses the loaded whisper engine and starts no whisper-cli process", async () => {
    const calls: string[] = [];
    const run: Run = async (command, args, options) => { calls.push(command); return wavRun(command, args, options); };
    const engine: WhisperEngine = { infer: async () => ({ language: "tr", text: " merhaba ", durationMs: 900 }), close() {} };
    expect(await createTranscriber(config, run, engine)(new Uint8Array([1]))).toEqual({ text: "merhaba", language: "tr", durationMs: 900 });
    expect(calls).not.toContain("whisper-cli");
  });
  it("transcriber: falls back to whisper-cli when the server cannot run", async () => {
    const run: Run = async (command, args, options) => {
      if (command === "whisper-cli") await writeFile(`${args[args.indexOf("-of") + 1]}.json`, JSON.stringify({ result: { language: "en" }, transcription: [{ text: "hi" }] }));
      return wavRun(command, args, options);
    };
    const engine: WhisperEngine = { infer: async () => { throw new Error("down"); }, close() {} };
    expect((await createTranscriber(config, run, engine)(new Uint8Array([1]))).text).toBe("hi");
  });

  const fakeChild = () => Object.assign(new EventEmitter(), { kill: () => true }) as never;
  it("whisper server: starts once, then reuses the loaded model for every question", async () => {
    let spawned = 0;
    const requests: string[] = [];
    const server = createWhisperServer("whisper-server", "/m.bin", {
      spawn: () => { spawned += 1; return fakeChild(); },
      readFile: async () => new Uint8Array([1]),
      fetch: (async (url: string, init?: RequestInit) => {
        requests.push(`${init?.method} ${url}`);
        return url.endsWith("/inference") ? Response.json({ language: "arabic", text: " مرحبا ", segments: [{ text: "مرحبا", end: 1.5 }] }) : new Response("ok");
      }) as typeof fetch,
    });
    expect(await server.infer("/a.wav", "auto")).toEqual({ language: "ar", text: "مرحبا", durationMs: 1500 });
    await server.infer("/b.wav", "auto");
    expect(spawned).toBe(1);
    expect(requests.filter((r) => r.endsWith("/inference"))).toHaveLength(2);
    expect(requests.every((r) => r.includes("127.0.0.1"))).toBe(true);
  });
  it("whisper server: a port held by another service that answers 404 is never treated as ready and is never sent audio", async () => {
    const requests: string[] = [];
    const server = createWhisperServer("whisper-server", "/m.bin", {
      spawn: () => fakeChild(),
      pickPort: async () => 8788,
      readFile: async () => new Uint8Array([1]),
      fetch: (async (url: string, init?: RequestInit) => {
        requests.push(`${init?.method} ${url}`);
        return new Response("not found", { status: 404 });
      }) as typeof fetch,
      startupMs: 500,
    });
    await expect(server.infer("/a.wav", "en")).rejects.toThrow();
    expect(requests.some((r) => r.includes("/inference"))).toBe(false);
    expect(requests.length).toBeLessThan(10);
    await expect(server.infer("/a.wav", "en")).rejects.toThrow("a moment ago");
  });
  it("whisper server: asks the OS for a free port, not a fixed one", async () => {
    const ports: string[] = [];
    const server = createWhisperServer("whisper-server", "/m.bin", {
      spawn: (_command, args) => { ports.push(args[args.indexOf("--port") + 1] as string); return fakeChild(); },
      readFile: async () => new Uint8Array([1]),
      fetch: (async (url: string) => (url.endsWith("/inference") ? Response.json({ text: "hi" }) : new Response("ok"))) as typeof fetch,
    });
    await server.infer("/a.wav", "en");
    expect(Number(ports[0])).toBeGreaterThan(0);
    expect(ports[0]).not.toBe("8788");
  });
  it("whisper server: a reply that is not a whisper result is an error, so whisper-cli takes over", async () => {
    const server = createWhisperServer("whisper-server", "/m.bin", {
      spawn: () => fakeChild(),
      pickPort: async () => 9999,
      readFile: async () => new Uint8Array([1]),
      fetch: (async (url: string) => (url.endsWith("/inference") ? Response.json({ error: "x" }) : new Response("ok"))) as typeof fetch,
    });
    await expect(server.infer("/a.wav", "en")).rejects.toThrow();
  });
  it("whisper server: an inference that hangs past the timeout throws so whisper-cli takes over, and the stuck server is stopped", async () => {
    let killed = 0;
    const server = createWhisperServer("whisper-server", "/m.bin", {
      spawn: () => Object.assign(new EventEmitter(), { kill: () => { killed += 1; return true; } }) as never,
      pickPort: async () => 9999,
      readFile: async () => new Uint8Array([1]),
      // Like the real fetch: a request without a signal never settles; an aborted one rejects.
      fetch: (async (url: string, init?: RequestInit) => {
        if (!url.endsWith("/inference")) return new Response("ok");
        return new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)));
      }) as typeof fetch,
      inferenceMs: 50,
    });
    await expect(server.infer("/a.wav", "en")).rejects.toThrow();
    expect(killed).toBe(1);
  }, 2_000);
  it("whisper server: a missing binary makes infer throw so the caller can fall back", async () => {
    const server = createWhisperServer("whisper-server", "/m.bin", {
      spawn: () => { const child = fakeChild() as unknown as EventEmitter; queueMicrotask(() => child.emit("error", new Error("ENOENT"))); return child as never; },
      fetch: (async () => { throw new Error("refused"); }) as typeof fetch,
      startupMs: 2000,
    });
    await expect(server.infer("/a.wav", "en")).rejects.toThrow();
    await expect(server.infer("/a.wav", "en")).rejects.toThrow("not installed");
  });
});

describe("doctor: on-device recognition", () => {
  const check = (stdout: string | Error) => {
    const run: Run = async () => { if (stdout instanceof Error) throw stdout; return { stdout, stderr: "" }; };
    return createDoctorChecks(config, run, "/built/push-to-talk").find((c) => c.name === "on-device recognition")!.run();
  };
  it("doctor: all-languages mode with a language missing fails, not warns, since no Mac question is recognised, and says where to add it", async () => {
    const result = await check("en-US ok\nar-SA missing\ntr-TR missing\n");
    expect(result.status).toBe("fail");
    expect(result.detail).toMatch(/^the wake phrase's older recogniser is missing ar-SA, tr-TR/);
    expect(result.detail.length).toBeLessThanOrEqual(300);
    expect(result.fix).toContain("Keyboard > Dictation > Languages");
  });
  it("doctor: a missing language turns off only its own hotkey key, and the wake phrase needs all three in all mode", async () => {
    const result = await check("en-US ok\nar-SA missing\ntr-TR ok\nmode all\n");
    // An older helper does not report the newer engine, so Arabic is "not known", never guessed off.
    expect(result.detail).toContain("Hotkey keys on: English, Turkish; not known, rebuild the helper: Arabic");
    expect(result.detail).toMatch(/wake phrase recognises nothing until all three/);
    expect(result.detail).not.toMatch(/no voice question on the Mac is recognised/);
    expect(result.detail.length).toBeLessThanOrEqual(300);
  });
  it("doctor: english mode names the wake phrase, not the hotkey, as what relies on the confidence check", async () => {
    const result = await check("en-US ok\nar-SA missing\ntr-TR missing\nmode english\n");
    expect(result.detail).toMatch(/for the wake phrase/);
    expect(result.detail).toContain("Hotkey keys on: English; not known, rebuild the helper: Arabic, Turkish");
    expect(result.fix).toContain("VOICE_APPLE_MODE=all");
    expect(result.fix).toContain("Keyboard > Dictation > Languages");
  });
  it("doctor: english mode with English missing still leaves a downloaded Arabic or Turkish key on", async () => {
    const result = await check("en-US missing\nar-SA ok\ntr-TR missing\nmode english\n");
    expect(result.detail).toContain("Hotkey keys on: Arabic; not known, rebuild the helper: English, Turkish");
  });
  it("doctor: ok says all three hotkey keys and the wake phrase work", async () => {
    expect((await check("en-US ok\nar-SA ok\ntr-TR ok\n")).detail).toMatch(/all three hotkey keys and the wake phrase/);
  });
  it("doctor: english mode with English available warns that Arabic and Turkish rely on the confidence fallback", async () => {
    const result = await check("en-US ok\nar-SA missing\ntr-TR missing\nmode english\n");
    expect(result.status).toBe("skip");
    expect(result.detail).toMatch(/^WARNING: English-only mode is on.*Arabic and Turkish.*confidence check.*say it again/);
    expect(result.detail.length).toBeLessThanOrEqual(300);
  });
  it("doctor: english mode shows the minimum confidence actually in use", async () => {
    const result = await check("en-US ok\nar-SA missing\ntr-TR missing\nmode english\nmin_confidence 0.85\n");
    expect(result.detail).toContain("minimum confidence 0.85");
  });
  it("doctor: a min_confidence outside 0.5 to 1, a repeated one or a non-number is a rebuild warning", async () => {
    for (const line of ["min_confidence 0.075", "min_confidence 2", "min_confidence abc", "min_confidence 0.8\nmin_confidence 0.9"]) {
      expect((await check(`en-US ok\nar-SA ok\ntr-TR ok\nmode english\n${line}\n`)).detail, line).toMatch(/rebuilding/);
    }
  });
  it("doctor: english mode with English unavailable fails, not warns, since no Mac question can be recognised", async () => {
    const result = await check("en-US missing\nar-SA ok\ntr-TR ok\nmode english\n");
    expect(result.status).toBe("fail");
    expect(result.detail).toMatch(/^English-only mode is on, but the older English recogniser is missing, so the wake phrase recognises nothing/);
    expect(result.detail.length).toBeLessThanOrEqual(300);
  });
  it("doctor: an explicit all mode behaves as before", async () => {
    expect(await check("en-US ok\nar-SA missing\ntr-TR missing\nmode all\n")).toMatchObject({ status: "fail", detail: expect.stringMatching(/^the wake phrase's older recogniser is missing ar-SA, tr-TR/) });
    expect((await check("en-US ok\nar-SA ok\ntr-TR ok\nmode all\n")).status).toBe("ok");
  });
  it("doctor: an unknown or repeated mode line is a rebuild warning", async () => {
    expect((await check("en-US ok\nar-SA ok\ntr-TR ok\nmode both\n")).detail).toMatch(/rebuilding/);
    expect((await check("en-US ok\nar-SA ok\ntr-TR ok\nmode all\nmode english\n")).detail).toMatch(/rebuilding/);
  });
  it("timings: the engine can be apple_english, so the log shows which recogniser answered", () => {
    expect(TimingsRequestSchema.safeParse({ source: "mac", engine: "apple_english", steps: { apple: 120 } }).success).toBe(true);
    expect(TimingsRequestSchema.safeParse({ source: "mac", engine: "google", steps: { apple: 120 } }).success).toBe(false);
  });
  it("doctor: is ok when all three languages are recognised on-device", async () => {
    expect(await check("en-US ok\nar-SA ok\ntr-TR ok\n")).toMatchObject({ status: "ok" });
  });
  // The new engine (DictationTranscriber) lines, printed by helpers built from 15 Dec. A key works when either its
  // new-engine model or its older recogniser is on this Mac; the wake phrase uses only the older recogniser.
  const languages = [["en-US", "English"], ["ar-SA", "Arabic"], ["tr-TR", "Turkish"]] as const;
  const combos = [
    { name: "new ok", oldState: "missing", newState: "ok", works: true },
    { name: "old ok", oldState: "ok", newState: "missing", works: true },
    { name: "both", oldState: "ok", newState: "ok", works: true },
    { name: "neither", oldState: "missing", newState: "missing", works: false },
  ] as const;
  for (const mode of ["all", "english"] as const) {
    for (const [locale, name] of languages) {
      for (const combo of combos) {
        it(`doctor keys: ${name} with ${combo.name}, ${mode} mode`, async () => {
          const old = languages.map(([l]) => `${l} ${l === locale ? combo.oldState : "ok"}`);
          const fresh = languages.map(([l]) => `new ${l} ${l === locale ? combo.newState : "ok"}`);
          const result = await check([...old, `mode ${mode}`, ...fresh].join("\n") + "\n");
          const keys = result.detail.match(/Hotkey keys on: ([^;.]*)/)?.[1] ?? "";
          // A key that works through either engine is listed as on, never as off.
          const on = keys.split(", ").map((key) => key.replace(/ \(needs the Speech Recognition permission\)$/, ""));
          expect(on.includes(name), result.detail).toBe(combo.works);
          // Only a key the older recogniser alone serves carries the permission note.
          expect(keys.includes(`${name} (needs the Speech Recognition permission)`), result.detail).toBe(combo.name === "old ok");
          if (!combo.works) expect(result.detail).toMatch(new RegExp(`off: [^.]*${name}`));
          if (!combo.works && locale !== "en-US") expect(result.fix).toMatch(new RegExp(`press the ${name} key once`));
          if (!combo.works) expect(result.fix).toContain("Keyboard > Dictation");
          // The wake phrase: all three older recognisers in all mode, the older English one in english mode.
          const wakeBroken = combo.oldState === "missing" && (mode === "all" || locale === "en-US");
          if (wakeBroken) {
            expect(result.status).toBe("fail");
            expect(result.detail).toMatch(/wake phrase recognises nothing/);
          } else {
            expect(result.status).toBe(mode === "english" ? "skip" : "ok");
            expect(result.detail).not.toMatch(/recognises nothing/);
          }
          expect(result.detail.length).toBeLessThanOrEqual(400);
        });
      }
    }
  }
  it("doctor keys: in english mode, an old English recogniser missing with the new engine ready keeps the English key on and blames only the wake phrase", async () => {
    const result = await check("en-US missing\nar-SA ok\ntr-TR ok\nmode english\nnew en-US ok\nnew ar-SA ok\nnew tr-TR ok\n");
    expect(result.status).toBe("fail");
    expect(result.detail).toContain("Hotkey keys on: English, Arabic, Turkish.");
    expect(result.detail).not.toMatch(/English key[^.]*recognises nothing/);
    expect(result.detail).toMatch(/wake phrase recognises nothing/);
  });
  it("doctor keys: after pressing the Turkish key installs its model, the Turkish key is on, not off", async () => {
    const result = await check("en-US ok\nar-SA ok\ntr-TR missing\nmode english\nmin_confidence 0.5\nnew en-US ok\nnew ar-SA ok\nnew tr-TR ok\n");
    expect(result.detail).toContain("Hotkey keys on: English, Arabic, Turkish.");
    expect(result.detail).not.toMatch(/off: [^.]*Turkish/);
  });
  it("doctor keys: an old helper without the new-engine lines says a key with no older recogniser is not known, not off", async () => {
    const result = await check("en-US ok\nar-SA missing\ntr-TR ok\nmode english\n");
    expect(result.detail).toContain("Hotkey keys on: English, Turkish");
    expect(result.detail).toMatch(/not known[^.]*Arabic/);
    expect(result.detail).not.toMatch(/off: [^.]*Arabic/);
  });
  it("doctor keys: a key only the older recogniser serves says it needs the Speech Recognition permission; a new-engine key does not", async () => {
    const result = await check("en-US ok\nar-SA ok\ntr-TR missing\nmode english\nnew en-US ok\nnew ar-SA missing\nnew tr-TR ok\n");
    expect(result.detail).toContain("Hotkey keys on: English, Arabic (needs the Speech Recognition permission), Turkish.");
    // An older helper does not say which engine serves a key, so it gets no note.
    const old = await check("en-US ok\nar-SA missing\ntr-TR missing\nmode english\n");
    expect(old.detail).not.toContain("Speech Recognition permission");
  });
  it("doctor keys: a new-engine language the Mac does not support is off", async () => {
    const result = await check("en-US ok\nar-SA missing\ntr-TR ok\nmode english\nnew en-US ok\nnew ar-SA unsupported\nnew tr-TR ok\n");
    expect(result.detail).toMatch(/off: Arabic/);
  });
  it("doctor keys: new-engine lines that are partial, repeated or unknown are a rebuild warning", async () => {
    for (const extra of ["new en-US ok\n", "new en-US ok\nnew ar-SA ok\nnew tr-TR ok\nnew tr-TR ok\n", "new en-US maybe\nnew ar-SA ok\nnew tr-TR ok\n", "new fr-FR ok\nnew ar-SA ok\nnew tr-TR ok\n"]) {
      const result = await check(`en-US ok\nar-SA ok\ntr-TR ok\nmode all\n${extra}`);
      expect(result.status, extra).toBe("skip");
      expect(result.detail).toMatch(/rebuilding/);
    }
  });
  it("doctor keys: parseRecognisers keeps the older lines as before and adds the new engine when all three lines are there", () => {
    expect(parseRecognisers("en-US ok\nar-SA missing\ntr-TR ok\n")).toEqual({ states: { "en-US": "ok", "ar-SA": "missing", "tr-TR": "ok" }, mode: "all" });
    expect(parseRecognisers("en-US ok\nar-SA missing\ntr-TR ok\nnew en-US ok\nnew ar-SA missing\nnew tr-TR unsupported\n")?.newEngine).toEqual({ "en-US": "ok", "ar-SA": "missing", "tr-TR": "unsupported" });
  });
  it("doctor: does not fail when the helper is not built", async () => {
    expect((await check(new Error("nope"))).status).toBe("skip");
  });
  it("doctor: empty output is a rebuild warning, never ok", async () => {
    const result = await check("");
    expect(result.status).toBe("skip");
    expect(result.detail).toMatch(/^WARNING: .*rebuilding/);
  });
  it("doctor: garbage output, a missing language or a repeated one is a rebuild warning, never ok", async () => {
    for (const output of ["hello\n", "en-US ok\nar-SA ok\n", "en-US ok\nen-US ok\nar-SA ok\ntr-TR ok\n", "en-US ok\nar-SA ok\ntr-TR maybe\n", "en-US ok\nar-SA ok\ntr-TR ok\nextra\n"]) {
      const result = await check(output);
      expect(result.status, output).toBe("skip");
      expect(result.detail).toMatch(/^WARNING: /);
    }
  });
  it("doctor: a helper that times out (an old build opens as the full app) is a rebuild warning", async () => {
    const result = await check(Object.assign(new Error("timed out"), { killed: true, signal: "SIGTERM" }));
    expect(result.status).toBe("skip");
    expect(result.fix).toContain("quit Push to Talk");
  });
});
