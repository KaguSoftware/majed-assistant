import { writeFile } from "node:fs/promises";
import { AudioFrame } from "@livekit/rtc-node";
import { initializeLogger, llm } from "@livekit/agents";
import { beforeAll, describe, expect, it } from "vitest";
import type { Run } from "@assistant/voice";
import { BrainLLM, BrainSTT, SayTTS, lastUserText, loadLiveVoices, sayArgs } from "./adapters.js";
import { cleanForSpeech, encodeWav, wavPcm } from "./audio.js";
import { BrainError, createBrainClient, parseSseEvent, type BrainChatEvent, type BrainClient } from "./brain.js";
import { loadLiveConfig, liveKitUrlProblem } from "./config.js";
import { SESSION_OPTIONS } from "./worker.js";

beforeAll(() => initializeLogger({ pretty: false, level: "silent" }));

const CONVERSATION = "11111111-1111-4111-8111-111111111111";
const TURN = "22222222-2222-4222-8222-222222222222";

/** A fake brain that plays back scripted chat events and records what it was asked. */
function fakeBrain(events: BrainChatEvent[], options: { hang?: boolean; transcript?: string | BrainError } = {}) {
  const calls: { message: string; conversationId: string | undefined; signal: AbortSignal }[] = [];
  const wavs: Uint8Array[] = [];
  const brain: BrainClient = {
    async transcribe(wav) {
      wavs.push(wav);
      if (options.transcript instanceof BrainError) throw options.transcript;
      return { text: options.transcript ?? "what's on tomorrow", language: "en" };
    },
    async spoken() {},
    async *chat(message, conversationId, signal) {
      calls.push({ message, conversationId, signal });
      for (const event of events) yield event;
      if (options.hang) await new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted"))));
    },
  };
  return { brain, calls, wavs };
}

const started: BrainChatEvent = { type: "turn.started", turnId: TURN, conversationId: CONVERSATION };
const finished = (answer: string): BrainChatEvent => ({ type: "turn.finished", conversationId: CONVERSATION, answer });

function userSaid(text: string) {
  const ctx = llm.ChatContext.empty();
  ctx.addMessage({ role: "user", content: text });
  return ctx;
}

async function collectText(stream: llm.LLMStream) {
  let text = "";
  for await (const chunk of stream) text += chunk.delta?.content ?? "";
  return text;
}

describe("voice-live safety", () => {
  it("voice-live config: refuses a LiveKit Cloud URL, so my voice never leaves the Mac", () => {
    expect(liveKitUrlProblem("wss://my-project.livekit.cloud")).toMatch(/LiveKit Cloud/);
    expect(() => loadLiveConfig({ BRAIN_LOCAL_TOKEN: "t", LIVEKIT_URL: "wss://x.livekit.cloud" })).toThrow(/LiveKit Cloud/);
  });

  it("voice-live config: refuses a public LiveKit host and accepts this Mac or the tailnet", () => {
    expect(liveKitUrlProblem("wss://livekit.example.com")).toBeDefined();
    expect(liveKitUrlProblem("ws://127.0.0.1:7880")).toBeUndefined();
    expect(liveKitUrlProblem("ws://100.101.102.103:7880")).toBeUndefined();
    expect(liveKitUrlProblem("wss://macbook.tail1234.ts.net")).toBeUndefined();
    expect(liveKitUrlProblem("ws://100.200.1.1:7880")).toBeDefined();
  });

  it("voice-live package: never depends on the brain or a tool package, so it cannot start a second WhatsApp watcher", async () => {
    const pkg = (await import("../package.json", { with: { type: "json" } })).default as { dependencies: Record<string, string> };
    const ours = Object.keys(pkg.dependencies).filter((name) => name.startsWith("@assistant/"));
    expect(ours.sort()).toEqual(["@assistant/mcp-server", "@assistant/voice"]);
  });

  it("voice-live session: no preemptive replies, no LLM retries, interruptions detected locally", () => {
    expect(SESSION_OPTIONS.turnHandling.preemptiveGeneration.enabled).toBe(false);
    expect(SESSION_OPTIONS.connOptions.llmConnOptions.maxRetry).toBe(0);
    expect(SESSION_OPTIONS.turnHandling.interruption.mode).toBe("vad");
  });

  it("voice-live session: an interrupted answer waits longer than Whisper before resuming, so it does not briefly come back", () => {
    expect(SESSION_OPTIONS.turnHandling.interruption.falseInterruptionTimeout).toBeGreaterThanOrEqual(4000);
  });
});

describe("brain client", () => {
  it("brain client: parses chat SSE events and skips malformed ones", () => {
    expect(parseSseEvent('event: text.delta\ndata: {"type":"text.delta","text":"Hi"}')).toEqual({ type: "text.delta", text: "Hi" });
    expect(parseSseEvent("data: not json")).toBeUndefined();
    expect(parseSseEvent('data: {"type":"text.delta"}')).toBeUndefined();
  });

  it("brain client: streams a turn from /v1/chat with the local token and the conversation id", async () => {
    const sse = [
      `event: turn.started\ndata: ${JSON.stringify({ type: "turn.started", turnId: TURN, conversationId: CONVERSATION, model: "qwen", reason: "default" })}\n\n`,
      `event: text.delta\ndata: {"type":"text.delta","text":"Two "}\n\n`,
      `event: text.delta\ndata: {"type":"text.delta","text":"meetings."}\n\n`,
    ];
    let seen: { url: string; init: RequestInit } | undefined;
    const fakeFetch = (async (url: string, init: RequestInit) => {
      seen = { url, init };
      return new Response(new Blob(sse).stream(), { headers: { "content-type": "text/event-stream" } });
    }) as unknown as typeof fetch;
    const client = createBrainClient("http://127.0.0.1:8787", "local-token", fakeFetch);
    const events = [];
    for await (const event of client.chat("what's on tomorrow", CONVERSATION, new AbortController().signal)) events.push(event);
    expect(events.map((e) => e.type)).toEqual(["turn.started", "text.delta", "text.delta"]);
    expect(seen?.url).toBe("http://127.0.0.1:8787/v1/chat");
    expect((seen?.init.headers as Record<string, string>).authorization).toBe("Bearer local-token");
    expect(JSON.parse(String(seen?.init.body))).toEqual({ message: "what's on tomorrow", conversationId: CONVERSATION, voice: "continue" });
  });

  it("brain client: chat opts in to the interrupted stop reason, so a cut-off answer is kept", async () => {
    let headers: Record<string, string> | undefined;
    const fakeFetch = (async (_url: string, init: RequestInit) => {
      headers = init.headers as Record<string, string>;
      return new Response(new Blob([]).stream());
    }) as unknown as typeof fetch;
    for await (const _ of createBrainClient("http://127.0.0.1:8787", "t", fakeFetch).chat("hi", undefined, new AbortController().signal)) void _;
    expect(headers?.["x-assistant-stop-reasons"]).toBe("interrupted");
  });

  it("brain client: turns a brain error body into a BrainError with its code", async () => {
    const fakeFetch = (async () => Response.json({ error: { code: "no_speech", message: "nothing heard" } }, { status: 422 })) as unknown as typeof fetch;
    const client = createBrainClient("http://127.0.0.1:8787", "t", fakeFetch);
    await expect(client.transcribe(new Uint8Array(4))).rejects.toMatchObject({ status: 422, code: "no_speech" });
  });
});

describe("audio", () => {
  it("audio: a WAV written by encodeWav reads back to the same samples", () => {
    const samples = Int16Array.from([0, 1000, -1000, 32767, -32768]);
    const pcm = wavPcm(encodeWav(samples, 16000, 1));
    expect(Array.from(new Int16Array(pcm.slice().buffer))).toEqual(Array.from(samples));
  });

  it("audio: cleanForSpeech drops markdown, bullets and links", () => {
    expect(cleanForSpeech("**Tomorrow:**\n- 9:00 [standup](https://x.y)\n- see https://a.b")).toBe("Tomorrow: 9:00 standup see");
  });
});

describe("speech to text", () => {
  it("brain stt: sends each utterance to the brain as WAV and returns the transcript", async () => {
    const { brain, wavs } = fakeBrain([]);
    const stt = new BrainSTT(brain);
    const frame = new AudioFrame(new Int16Array(1600), 16000, 1, 1600);
    const event = await stt.recognize([frame]);
    expect(event.alternatives?.[0]?.text).toBe("what's on tomorrow");
    expect(String.fromCharCode(...(wavs[0]?.subarray(0, 4) ?? []))).toBe("RIFF");
  });

  it("brain stt: no speech in the clip gives an empty transcript instead of an error", async () => {
    const { brain } = fakeBrain([], { transcript: new BrainError(422, "no_speech", "nothing heard") });
    const event = await new BrainSTT(brain).recognize([new AudioFrame(new Int16Array(160), 16000, 1, 160)]);
    expect(event.alternatives?.[0]?.text).toBe("");
  });
});

describe("language model", () => {
  it("brain llm: streams the answer text and sends only my latest words", async () => {
    const { brain, calls } = fakeBrain([started, { type: "text.delta", text: "Two " }, { type: "text.delta", text: "meetings." }, finished("Two meetings.")]);
    const model = new BrainLLM(brain);
    expect(await collectText(model.chat({ chatCtx: userSaid("what's on tomorrow") }))).toBe("Two meetings.");
    expect(calls[0]?.message).toBe("what's on tomorrow");
  });

  it("brain llm: follow-up questions continue the same brain conversation", async () => {
    const { brain, calls } = fakeBrain([started, finished("ok")]);
    const model = new BrainLLM(brain);
    await collectText(model.chat({ chatCtx: userSaid("first") }));
    await collectText(model.chat({ chatCtx: userSaid("second") }));
    expect(calls.map((c) => c.conversationId)).toEqual([undefined, CONVERSATION]);
  });

  it("brain llm: an answer that never streamed is still read out", async () => {
    const { brain } = fakeBrain([started, finished("Today's Claude limit is reached.")]);
    expect(await collectText(new BrainLLM(brain).chat({ chatCtx: userSaid("ask Claude") }))).toBe("Today's Claude limit is reached.");
  });

  it("brain llm: closing the stream when I talk over it aborts the brain request", async () => {
    const { brain, calls } = fakeBrain([started, { type: "text.delta", text: "Long answer" }], { hang: true });
    const stream = new BrainLLM(brain).chat({ chatCtx: userSaid("tell me everything") });
    const first = await stream.next();
    expect(first.value?.delta?.content).toBe("Long answer");
    stream.close();
    expect(calls[0]?.signal.aborted).toBe(true);
  });

  it("brain llm: lastUserText ignores the assistant's own messages", () => {
    const ctx = userSaid("hello");
    ctx.addMessage({ role: "assistant", content: "hi" });
    expect(lastUserText(ctx)).toBe("hello");
  });
});

describe("text to speech", () => {
  /** The installed voices `say -v ?` lists on the fake Mac. */
  const INSTALLED = [
    "Samantha            en_US    # Hello.",
    "Jamie               en_GB    # Hello.",
    "Jamie (Premium)     en_GB    # Hello.",
    "Ava                 en_US    # Hello.",
    "Ava (Enhanced)      en_US    # Hello.",
    "Ava (Premium)       en_US    # Hello.",
    "Majed               ar_001   # Hello.",
    "Majed (Enhanced)    ar_001   # Hello.",
    "Yelda               tr_TR    # Hello.",
    "",
  ].join("\n");
  const VOICES = { en: "Jamie (Premium)", ar: "Majed (Enhanced)", tr: "Yelda" };

  /** A fake `say` that lists INSTALLED for `say -v ?`, else writes a short WAV to the -o path and records its call. */
  function fakeSay() {
    const calls: { args: readonly string[]; stdin: string | undefined }[] = [];
    const run: Run = async (_command, args, options) => {
      if (args[0] === "-v" && args[1] === "?") return { stdout: INSTALLED, stderr: "" };
      calls.push({ args, stdin: options?.stdin });
      const out = args[args.indexOf("-o") + 1] as string;
      await writeFile(out, encodeWav(new Int16Array(4800), 24000, 1));
      return { stdout: "", stderr: "" };
    };
    return { run, calls };
  }

  it("say tts: renders a sentence to 24 kHz frames, with the text on stdin and never in the arguments", async () => {
    const { run, calls } = fakeSay();
    const frame = await new SayTTS(run, VOICES).synthesize("**Two** meetings tomorrow.").collect();
    expect(frame.sampleRate).toBe(24000);
    expect(frame.samplesPerChannel).toBe(4800);
    expect(calls[0]?.stdin).toBe("Two meetings tomorrow.");
    expect(calls[0]?.args.join(" ")).not.toContain("meetings");
  });

  it("say tts: picks the Arabic voice for Arabic text", () => {
    expect(sayArgs("مرحبا بك", "/tmp/x.wav", VOICES).slice(0, 2)).toEqual(["-v", "Majed (Enhanced)"]);
  });

  it("live voice: speaks with VOICE_EN, not the hard-coded Samantha", async () => {
    const { run, calls } = fakeSay();
    const voices = await loadLiveVoices({ VOICE_EN: "Ava" }, run);
    await new SayTTS(run, voices).synthesize("Good morning.").collect();
    expect(calls[0]?.args.slice(0, 2)).toEqual(["-v", "Ava (Premium)"]);
  });

  it("live voice: uses the same Premium defaults as the Mac voice (Jamie, Majed, Yelda) when VOICE_EN, VOICE_AR and VOICE_TR are not set", async () => {
    const { run } = fakeSay();
    expect(await loadLiveVoices({}, run)).toEqual({ en: "Jamie (Premium)", ar: "Majed (Enhanced)", tr: "Yelda" });
  });

  it("live voice: uses the system voice instead of failing when no chosen or fallback voice is installed", async () => {
    const run: Run = async () => ({ stdout: "Fred                en_US    # Hi\n", stderr: "" });
    const voices = await loadLiveVoices({}, run);
    expect(sayArgs("Hello", "/tmp/x.wav", voices)).not.toContain("-v");
  });
});
