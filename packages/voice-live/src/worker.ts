/**
 * The live-voice agent worker. It joins each LiveKit room on this Mac, listens
 * with Silero VAD, transcribes with the brain's Whisper, answers through the
 * brain's /v1/chat and speaks with `say`. It never loads the tool packages.
 *
 *   tsx --env-file=<repo>/.env.local src/worker.ts dev
 */
import { fileURLToPath } from "node:url";
import { systemRun } from "@assistant/voice";
import { ServerOptions, cli, defineAgent, voice, type JobContext, type JobProcess } from "@livekit/agents";
import * as silero from "@livekit/agents-plugin-silero";
import { BrainLLM, BrainSTT, SayTTS } from "./adapters.js";
import { createBrainClient } from "./brain.js";
import { loadLiveConfig } from "./config.js";

/** Turn-taking settings, kept in one place so tests can check them. */
export const SESSION_OPTIONS = {
  turnHandling: {
    turnDetection: "vad",
    endpointing: { mode: "fixed", minDelay: 500, maxDelay: 3000 },
    // "vad" keeps interruption detection on this Mac; talking for half a second over the answer pauses it.
    // It is dropped once my words are transcribed, or resumes if they were only noise. Whisper takes
    // 2 to 3 s after I stop, so the wait must be longer than that or the old answer briefly comes back.
    interruption: { enabled: true, mode: "vad", minDuration: 500, resumeFalseInterruption: true, falseInterruptionTimeout: 4000 },
    // Starting a reply before I finish would start a real brain turn, tools and all.
    preemptiveGeneration: { enabled: false },
  },
  connOptions: { llmConnOptions: { maxRetry: 0 }, sttConnOptions: { maxRetry: 1 } },
} as const;

export default defineAgent({
  prewarm: async (proc: JobProcess) => {
    proc.userData.vad = await silero.VAD.load();
  },
  entry: async (ctx: JobContext) => {
    const config = loadLiveConfig(process.env);
    const brain = createBrainClient(config.brainUrl, config.brainToken);
    const session = new voice.AgentSession({
      vad: ctx.proc.userData.vad as silero.VAD,
      stt: new BrainSTT(brain),
      llm: new BrainLLM(brain),
      tts: new SayTTS(systemRun),
      ...SESSION_OPTIONS,
    });
    await session.start({ agent: new voice.Agent({ instructions: "" }), room: ctx.room });
    await ctx.connect();
  },
});

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const config = loadLiveConfig(process.env);
  cli.runApp(
    new ServerOptions({
      agent: fileURLToPath(import.meta.url),
      wsURL: config.liveKitUrl,
      apiKey: config.liveKitKey,
      apiSecret: config.liveKitSecret,
      host: "127.0.0.1",
    }),
  );
}
