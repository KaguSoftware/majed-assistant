/**
 * End-to-end check of the live loop without a microphone: joins a room like the
 * test page does, speaks a question made with `say`, waits for the agent to
 * answer, then talks over the answer and checks the agent stops. Makes two real
 * brain turns, so it needs the brain, livekit-server and the worker running.
 *
 *   tsx --env-file=<repo>/.env.local src/smoke.ts
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { systemRun } from "@assistant/voice";
import {
  AudioFrame,
  AudioSource,
  AudioStream,
  LocalAudioTrack,
  Room,
  RoomEvent,
  TrackKind,
  TrackPublishOptions,
  TrackSource,
  type Participant,
  type RemoteTrack,
} from "@livekit/rtc-node";
import { wavPcm } from "./audio.js";
import { loadLiveConfig } from "./config.js";
import { roomToken } from "./page-server.js";

const RATE = 16_000;
const FRAME = RATE / 100;

async function speech(text: string): Promise<Int16Array> {
  const dir = await mkdtemp(join(tmpdir(), "voice-live-smoke-"));
  try {
    const file = join(dir, "q.wav");
    await systemRun("say", ["-v", "Samantha", "--file-format=WAVE", `--data-format=LEI16@${RATE}`, "-o", file, "-f", "-"], { stdin: text });
    const pcm = wavPcm(new Uint8Array(await readFile(file)));
    return new Int16Array(pcm.slice().buffer);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Feeds audio into the room in real time, 10 ms per frame. */
async function play(source: AudioSource, samples: Int16Array) {
  for (let i = 0; i < samples.length; i += FRAME) {
    const chunk = new Int16Array(FRAME);
    chunk.set(samples.subarray(i, i + FRAME));
    await source.captureFrame(new AudioFrame(chunk, RATE, 1, FRAME));
  }
}

const silence = (ms: number) => new Int16Array((RATE * ms) / 1000);
const now = () => performance.now();

async function main() {
  const config = loadLiveConfig(process.env);
  const room = new Room();
  const states: { state: string; at: number }[] = [];
  let agentAudioAt: number | undefined;
  let lastAgentAudioAt = 0;

  room.on(RoomEvent.ParticipantAttributesChanged, (_changed: Record<string, string>, participant: Participant) => {
    const state = participant.attributes["lk.agent.state"];
    if (state && states.at(-1)?.state !== state) {
      states.push({ state, at: now() });
      console.log(`${(now() / 1000).toFixed(2)}s agent: ${state}`);
    }
  });
  room.on(RoomEvent.TrackSubscribed, (track: RemoteTrack) => {
    if (track.kind !== TrackKind.KIND_AUDIO) return;
    void (async () => {
      for await (const frame of new AudioStream(track, RATE, 1)) {
        let peak = 0;
        for (const s of frame.data) peak = Math.max(peak, Math.abs(s));
        if (peak > 500) {
          agentAudioAt ??= now();
          lastAgentAudioAt = now();
        }
      }
    })();
  });

  await room.connect(config.liveKitUrl, await roomToken(config, `smoke-${randomUUID()}`), { autoSubscribe: true, dynacast: false });
  const source = new AudioSource(RATE, 1);
  const track = LocalAudioTrack.createAudioTrack("mic", source);
  await room.localParticipant!.publishTrack(track, new TrackPublishOptions({ source: TrackSource.SOURCE_MICROPHONE }));

  const until = async (check: () => boolean, ms: number) => {
    const end = now() + ms;
    while (!check() && now() < end) await play(source, silence(100));
    return check();
  };

  // The agent may set its state before the change event reaches us, so read the current attributes too.
  const agentListening = () =>
    states.some((s) => s.state === "listening") || [...room.remoteParticipants.values()].some((p) => p.attributes["lk.agent.state"] === "listening");
  if (!(await until(agentListening, 20_000))) throw new Error("the agent never joined the room");

  // Harmless and long: no tools, no private data, and long enough to talk over after the 3 s echo warmup.
  const question = await speech("Tell me a made-up story about a lighthouse keeper, about fifteen sentences long. Don't use any tools.");
  await play(source, question);
  const askedAt = now();
  if (!(await until(() => agentAudioAt !== undefined, 90_000))) throw new Error("no spoken answer within 90 seconds");
  console.log(`first answer audio ${((agentAudioAt! - askedAt) / 1000).toFixed(2)}s after I stopped talking`);

  // The first 3 s of a session's first answer cannot be interrupted (echo cancellation warmup), so wait past that.
  const interruption = await speech("Okay, stop there.");
  await until(() => false, 6_000);
  const interruptAt = now();
  if (interruptAt - lastAgentAudioAt > 300) throw new Error("the answer ended before I could talk over it; ask for a longer one");
  await play(source, interruption);
  // A real barge-in: answer audio gone for a full second, and it stopped within 2 s of my starting to talk.
  const stopped = (await until(() => now() - lastAgentAudioAt > 1_000, 5_000)) && lastAgentAudioAt - interruptAt < 2_000;
  console.log(
    stopped
      ? `answer audio stopped ${((lastAgentAudioAt - interruptAt) / 1000).toFixed(2)}s after I started talking over it (my words took ${(interruption.length / RATE).toFixed(2)}s)`
      : "answer kept playing after I talked over it",
  );

  // Talking over the answer first pauses it; once my words are transcribed the old reply is cancelled
  // and the agent starts thinking about what I said. Stay in the room until that happens.
  const statesBefore = states.length;
  const replaced = await until(() => states.slice(statesBefore).some((s) => s.state === "thinking"), 20_000);
  console.log(replaced ? "the agent dropped the old answer and took up my new words" : "the agent never took up my new words");

  await until(() => false, 1_000);
  await room.disconnect();
  const ok = stopped && replaced;
  console.log(ok ? "SMOKE OK" : "SMOKE FAILED: interrupting did not stop and replace the answer");
  process.exit(ok ? 0 : 1);
}

main().catch((error: unknown) => {
  console.error("SMOKE FAILED:", error instanceof Error ? error.message : error);
  process.exit(1);
});
