/**
 * The live-voice agent worker. It joins each LiveKit room on this Mac, listens
 * with Silero VAD, transcribes with the brain's Whisper, answers through the
 * brain's /v1/chat and speaks with `say`. It never loads the tool packages.
 *
 * At login it runs as a launchd service (launchd/, `pnpm run services:install`) with `start`:
 *   tsx --env-file=<repo>/.env.local src/worker.ts start
 */
import { fileURLToPath } from "node:url";
import { WORKER_HEALTH_PORT, keychainSecret, systemRun } from "@assistant/voice";
import { ServerOptions, cli, defineAgent, voice, type JobContext, type JobProcess } from "@livekit/agents";
import * as silero from "@livekit/agents-plugin-silero";
import { BrainLLM, BrainSTT, SayTTS, createSpokenReporter, loadLiveVoices, type LiveVoices } from "./adapters.js";
import { createBrainClient } from "./brain.js";
import { loadLiveConfig, loadLiveConfigWithKeys } from "./config.js";
import { MutableVAD, createMicMute, followMicMute } from "./mic-mute.js";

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

/**
 * How the worker runs. `start` (production mode) would otherwise keep four idle
 * processes and refuse rooms when the Mac's CPU is over 70% busy, which it often
 * is while Claude Code runs; one person needs one warm process and no load limit.
 * The health check (200 while registered with the LiveKit server) is what
 * `pnpm run doctor` reads, on 127.0.0.1 only.
 */
export const SERVER_SETTINGS = {
  host: "127.0.0.1",
  port: WORKER_HEALTH_PORT,
  numIdleProcesses: 1,
  loadThreshold: Number.POSITIVE_INFINITY,
} as const;

export default defineAgent({
  prewarm: async (proc: JobProcess) => {
    proc.userData.vad = await silero.VAD.load();
    // The same voices as the Mac and phone voice (VOICE_EN, VOICE_AR, VOICE_TR, Premium first), read once per process.
    proc.userData.voices = await loadLiveVoices(process.env, systemRun);
  },
  entry: async (ctx: JobContext) => {
    const config = loadLiveConfig(process.env);
    const brain = createBrainClient(config.brainUrl, config.brainToken);
    const model = new BrainLLM(brain);
    const vad = new MutableVAD(ctx.proc.userData.vad as silero.VAD);
    const session = new voice.AgentSession({
      vad,
      stt: new BrainSTT(brain),
      llm: model,
      tts: new SayTTS(systemRun, ctx.proc.userData.voices as LiveVoices),
      ...SESSION_OPTIONS,
    });
    // When Majed cuts an answer off, the brain keeps only the part he heard.
    const reportSpoken = createSpokenReporter(model, brain, (line) => console.warn(line));
    session.on(voice.AgentSessionEventTypes.ConversationItemAdded, (event) => void reportSpoken(event.item));
    await session.start({ agent: new voice.Agent({ instructions: "" }), room: ctx.room });
    followMicMute(ctx.room, createMicMute(session, vad));
    await ctx.connect();
  },
});

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const config = await loadLiveConfigWithKeys(process.env, keychainSecret(systemRun));
  cli.runApp(
    new ServerOptions({
      agent: fileURLToPath(import.meta.url),
      wsURL: config.liveKitUrl,
      apiKey: config.liveKitKey,
      apiSecret: config.liveKitSecret,
      ...SERVER_SETTINGS,
    }),
  );
}
