import { EventEmitter } from "node:events";
import { VAD, VADEventType, VADStream, initializeLogger, type VADEvent } from "@livekit/agents";
import { AudioFrame, RoomEvent, TrackSource, type Room } from "@livekit/rtc-node";
import { beforeAll, describe, expect, it } from "vitest";
import { MutableVAD, createMicMute, followMicMute } from "./mic-mute.js";

beforeAll(() => initializeLogger({ pretty: false, level: "silent" }));

const settle = () => new Promise((resolve) => setTimeout(resolve, 10));
const frame = (sample: number) => new AudioFrame(new Int16Array(160).fill(sample), 16_000, 1, 160);
const SPEECH = frame(1000);
const SILENCE = frame(0);

const vadEvent = (type: VADEventType, frames: AudioFrame[]): VADEvent => ({
  type,
  samplesIndex: 0,
  timestamp: 0,
  speechDuration: frames.length * 10,
  silenceDuration: 0,
  frames,
  probability: 1,
  inferenceDuration: 0,
  speaking: type === VADEventType.START_OF_SPEECH,
  rawAccumulatedSilence: 0,
  rawAccumulatedSpeech: 0,
});

/** Voice detection without a model: any loud frame is speech, and one silent frame ends it. A flush forgets everything. */
class FakeVADStream extends VADStream {
  constructor(vad: VAD) {
    super(vad);
    void this.#run();
  }

  async #run() {
    let heard: AudioFrame[] = [];
    for (;;) {
      const { done, value } = await this.inputReader.read();
      if (done) return;
      if (typeof value === "symbol") {
        heard = [];
      } else if (value.data[0] !== 0) {
        heard.push(value);
        if (heard.length === 1) this.sendVADEvent(vadEvent(VADEventType.START_OF_SPEECH, [...heard]));
      } else if (heard.length > 0) {
        this.sendVADEvent(vadEvent(VADEventType.END_OF_SPEECH, heard));
        heard = [];
      }
    }
  }
}

class FakeVAD extends VAD {
  label = "fake-vad";
  constructor() {
    super({ updateInterval: 32 });
  }
  stream(): VADStream {
    return new FakeVADStream(this);
  }
}

/** A session that listens like LiveKit's: frames reach voice detection only while its audio input is on. */
function fakeSession() {
  const vad = new MutableVAD(new FakeVAD());
  const stream = vad.stream();
  const calls: string[] = [];
  const started: number[] = [];
  /** The number of speech frames in each finished utterance, which is what would be transcribed and start a turn. */
  const turns: number[] = [];
  let audioEnabled = true;
  void (async () => {
    for await (const event of stream) {
      if (event.type === VADEventType.START_OF_SPEECH) started.push(event.frames.length);
      if (event.type === VADEventType.END_OF_SPEECH) turns.push(event.frames.length);
    }
  })();
  const session = {
    input: {
      setAudioEnabled(enabled: boolean) {
        audioEnabled = enabled;
        calls.push(`audio:${enabled}`);
      },
    },
    clearUserTurn() {
      calls.push("clear");
    },
  };
  return {
    vad,
    stream,
    calls,
    started,
    turns,
    mic: createMicMute(session, vad),
    /** Audio from the room. `late` frames were already past the session's input when it was turned off. */
    async hear(frames: AudioFrame[], { late = false } = {}) {
      for (const f of frames) if (audioEnabled || late) stream.pushFrame(f);
      await settle();
    },
  };
}

describe("microphone mute", () => {
  it("mic mute: unmuted speech starts a turn as before", async () => {
    const s = fakeSession();
    await s.hear([SPEECH, SPEECH, SILENCE]);
    expect(s.turns).toEqual([2]);
    expect(s.calls).toEqual([]);
  });

  it("mic mute: while muted no speech is noticed and no turn starts", async () => {
    const s = fakeSession();
    s.mic.setMuted(true);
    await s.hear([SPEECH, SPEECH, SILENCE, SPEECH, SILENCE]);
    expect(s.started).toEqual([]);
    expect(s.turns).toEqual([]);
  });

  it("mic mute: audio already on its way when I mute starts no turn", async () => {
    const s = fakeSession();
    s.mic.setMuted(true);
    await s.hear([SPEECH, SILENCE], { late: true });
    expect(s.started).toEqual([]);
    expect(s.turns).toEqual([]);
  });

  it("mic mute: muting mid-sentence turns the input off, then drops the session's partial turn", () => {
    const s = fakeSession();
    s.mic.setMuted(true);
    expect(s.calls).toEqual(["audio:false", "clear"]);
  });

  it("mic mute: what I said before muting mid-sentence is never sent, not even after unmuting", async () => {
    const s = fakeSession();
    await s.hear([SPEECH, SPEECH, SPEECH]);
    s.mic.setMuted(true);
    await s.hear([SPEECH], { late: true });
    s.mic.setMuted(false);
    await s.hear([SILENCE]);
    expect(s.turns).toEqual([]);
  });

  it("mic mute: unmuting listens again, with only the new words in the turn", async () => {
    const s = fakeSession();
    await s.hear([SPEECH, SPEECH, SPEECH]);
    s.mic.setMuted(true);
    s.mic.setMuted(false);
    await s.hear([SPEECH, SILENCE]);
    expect(s.turns).toEqual([1]);
    expect(s.calls).toEqual(["audio:false", "clear", "audio:true"]);
  });

  it("mic mute: a repeated mute does nothing, so it cannot clear a later turn", () => {
    const s = fakeSession();
    s.mic.setMuted(false);
    s.mic.setMuted(true);
    s.mic.setMuted(true);
    expect(s.calls).toEqual(["audio:false", "clear"]);
    expect(s.mic.muted).toBe(true);
  });

  it("mic mute: a stream the session already closed does not break muting", () => {
    const s = fakeSession();
    s.vad.stream().close();
    expect(() => s.mic.setMuted(true)).not.toThrow();
    expect(() => s.mic.setMuted(false)).not.toThrow();
  });
});

describe("following the room's mute", () => {
  const microphone = (muted: boolean) => ({ source: TrackSource.SOURCE_MICROPHONE, muted });

  function fakeRoom(existing: Array<ReturnType<typeof microphone>> = []) {
    const events = new EventEmitter();
    const trackPublications = new Map(existing.map((publication, i) => [String(i), publication]));
    const room = Object.assign(events, { remoteParticipants: new Map([["majed", { trackPublications }]]) });
    const s = fakeSession();
    followMicMute(room as unknown as Room, s.mic);
    return { events, mic: s.mic };
  }

  it("mic mute: follows the microphone track being muted and unmuted in the room", () => {
    const { events, mic } = fakeRoom();
    events.emit(RoomEvent.TrackMuted, microphone(true), {});
    expect(mic.muted).toBe(true);
    events.emit(RoomEvent.TrackUnmuted, microphone(false), {});
    expect(mic.muted).toBe(false);
  });

  it("mic mute: a track that is not the microphone changes nothing", () => {
    const { events, mic } = fakeRoom();
    events.emit(RoomEvent.TrackMuted, { source: TrackSource.SOURCE_CAMERA, muted: true }, {});
    expect(mic.muted).toBe(false);
  });

  it("mic mute: a microphone that was muted before the worker joined, or comes back muted after a reconnect, stays muted", () => {
    expect(fakeRoom([microphone(true)]).mic.muted).toBe(true);
    const { events, mic } = fakeRoom();
    events.emit(RoomEvent.TrackSubscribed, {}, microphone(true), {});
    expect(mic.muted).toBe(true);
  });
});
