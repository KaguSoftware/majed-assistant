/**
 * Muting my microphone in a live conversation. The page mutes its microphone
 * track, LiveKit tells the worker, and the worker stops listening: no audio
 * reaches voice detection or Whisper, whatever I was in the middle of saying is
 * thrown away, and no turn starts. Only input is touched, so an answer being
 * spoken carries on.
 */
import { VAD, VADStream } from "@livekit/agents";
import { RoomEvent, TrackSource, type Room } from "@livekit/rtc-node";

/**
 * The session's voice detection with a mute. The session and its speech to text
 * each open a stream here. While muted no stream reports anything, so audio
 * already on its way when I mute cannot start a turn or pause an answer. Both
 * muting and unmuting wipe each stream's half-heard speech.
 */
export class MutableVAD extends VAD {
  label = "mutable-vad";
  readonly #inner: VAD;
  readonly #streams = new Set<VADStream>();
  #muted = false;

  constructor(inner: VAD) {
    super(inner.capabilities);
    this.#inner = inner;
    inner.on("metrics_collected", (metrics) => this.emit("metrics_collected", metrics));
  }

  override get minSilenceDuration(): number | null {
    return this.#inner.minSilenceDuration;
  }

  stream(): VADStream {
    const stream = this.#inner.stream();
    const next = stream.next.bind(stream);
    stream.next = async () => {
      for (;;) {
        const result = await next();
        if (result.done || !this.#muted) return result;
      }
    };
    this.#streams.add(stream);
    return stream;
  }

  setMuted(muted: boolean): void {
    this.#muted = muted;
    for (const stream of this.#streams) {
      try {
        // LiveKit's hard segment boundary: drops the speech and silence gathered so far.
        stream.flush();
      } catch {
        // The session closed this stream (it opens a new one for speech to text after each mute).
        this.#streams.delete(stream);
      }
    }
  }
}

/** The parts of LiveKit's AgentSession that muting uses. */
export interface MutableSession {
  input: { setAudioEnabled(enabled: boolean): void };
  clearUserTurn(): void;
}

export interface MicMute {
  readonly muted: boolean;
  setMuted(muted: boolean): void;
}

export function createMicMute(session: MutableSession, vad: Pick<MutableVAD, "setMuted">): MicMute {
  let current = false;
  return {
    get muted() {
      return current;
    },
    setMuted(muted) {
      if (muted === current) return;
      current = muted;
      vad.setMuted(muted);
      // Off, the session drops every frame, and an answer paused by my voice resumes.
      session.input.setAudioEnabled(!muted);
      // Drops the partial audio, the transcript and any transcription or turn still on its way.
      if (muted) session.clearUserTurn();
    },
  };
}

/** Follows the mute state of the microphone track in the room, from the Mac page or the phone alike. Call it once the session runs. */
export function followMicMute(room: Pick<Room, "on" | "remoteParticipants">, mic: MicMute): void {
  const follow = (publication: { source?: TrackSource | undefined; muted?: boolean | undefined }, muted = publication.muted ?? false) => {
    if (publication.source === TrackSource.SOURCE_MICROPHONE) mic.setMuted(muted);
  };
  room.on(RoomEvent.TrackMuted, (publication) => follow(publication, true));
  room.on(RoomEvent.TrackUnmuted, (publication) => follow(publication, false));
  // A track published again after a reconnect, or muted before the worker joined, says itself whether it is muted.
  room.on(RoomEvent.TrackSubscribed, (_track, publication) => follow(publication));
  for (const participant of room.remoteParticipants.values()) {
    for (const publication of participant.trackPublications.values()) follow(publication);
  }
}
