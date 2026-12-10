import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { detectReplyLanguage, loadVoiceNames, pickVoices, readInstalledVoices, type Language, type Run } from "@assistant/voice";
import {
  AudioByteStream,
  DEFAULT_API_CONNECT_OPTIONS,
  llm,
  mergeFrames,
  normalizeLanguage,
  stt,
  tts,
  type APIConnectOptions,
  type AudioBuffer,
} from "@livekit/agents";
import { cleanForSpeech, encodeWav, wavPcm } from "./audio.js";
import { BrainError, type BrainClient } from "./brain.js";
import { PROGRESS_TIMING, TurnProgress, type ProgressTiming } from "./progress.js";

/**
 * Speech to text through the brain's Whisper. It is not streaming: the session
 * cuts my speech into utterances with the VAD and sends each one here whole.
 */
export class BrainSTT extends stt.STT {
  label = "brain-whisper";
  readonly #brain: BrainClient;

  constructor(brain: BrainClient) {
    super({ streaming: false, interimResults: false });
    this.#brain = brain;
  }

  protected async _recognize(buffer: AudioBuffer, abortSignal?: AbortSignal): Promise<stt.SpeechEvent> {
    const frame = mergeFrames(buffer);
    const wav = encodeWav(frame.data, frame.sampleRate, frame.channels);
    let text = "";
    let language = "en";
    try {
      const transcript = await this.#brain.transcribe(wav, abortSignal);
      text = transcript.text.trim();
      language = transcript.language;
    } catch (error) {
      // A cough or a door is not a question: "no_speech" becomes an empty transcript, which starts no turn.
      if (!(error instanceof BrainError && error.code === "no_speech")) throw error;
    }
    return {
      type: stt.SpeechEventType.FINAL_TRANSCRIPT,
      alternatives: [{ language: normalizeLanguage(language), text, startTime: 0, endTime: 0, confidence: text ? 1 : 0 }],
    };
  }

  stream(): stt.SpeechStream {
    throw new Error("BrainSTT is not streaming; the session wraps it with the VAD");
  }
}

/**
 * The brain as the session's language model. It sends only my latest words; the
 * brain keeps the conversation, the tools, the approvals and the logs. Closing
 * the stream (which the session does when I talk over it) aborts the request,
 * and the brain stops the turn when its stream closes.
 */
export class BrainLLM extends llm.LLM {
  readonly brain: BrainClient;
  conversationId: string | undefined;
  /** The last few brain turns and the text each streamed, newest last, to match a cut-off answer to its turn. */
  readonly recentTurns: Array<{ turnId: string; text: string }> = [];
  /** A spoken-text report still on its way. The next chat waits for it, so that turn's history is already shortened. */
  pendingSpoken: Promise<void> | undefined;
  /** How long the next chat waits for a pending report at most, so a failed report never holds up the conversation. */
  readonly spokenWaitMs: number;

  /** When to speak progress lines while a turn is busy, or false for none. */
  readonly progress: ProgressTiming | false;

  constructor(brain: BrainClient, options: { spokenWaitMs?: number; progress?: ProgressTiming | false } = {}) {
    super();
    this.brain = brain;
    this.spokenWaitMs = options.spokenWaitMs ?? SPOKEN_WAIT_MS;
    this.progress = options.progress ?? PROGRESS_TIMING;
  }

  label(): string {
    return "brain";
  }

  chat({ chatCtx, toolCtx, connOptions }: { chatCtx: llm.ChatContext; toolCtx?: llm.ToolContext; connOptions?: APIConnectOptions }): llm.LLMStream {
    return new BrainLLMStream(this, {
      chatCtx,
      ...(toolCtx ? { toolCtx } : {}),
      connOptions: { ...DEFAULT_API_CONNECT_OPTIONS, ...connOptions, maxRetry: 0 },
    });
  }
}

/** The text of the last thing I said in this session's history. */
export function lastUserText(chatCtx: llm.ChatContext): string | undefined {
  for (let i = chatCtx.items.length - 1; i >= 0; i--) {
    const item = chatCtx.items[i];
    if (item instanceof llm.ChatMessage && item.role === "user") return item.textContent?.trim() || undefined;
  }
  return undefined;
}

class BrainLLMStream extends llm.LLMStream {
  readonly #owner: BrainLLM;

  constructor(owner: BrainLLM, options: { chatCtx: llm.ChatContext; toolCtx?: llm.ToolContext; connOptions: APIConnectOptions }) {
    super(owner, options);
    this.#owner = owner;
  }

  protected async run(): Promise<void> {
    const message = lastUserText(this.chatCtx);
    if (!message) return;
    const pending = this.#owner.pendingSpoken;
    if (pending) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([pending, new Promise<void>((resolve) => (timer = setTimeout(resolve, this.#owner.spokenWaitMs)))]);
      clearTimeout(timer);
    }
    const id = randomUUID();
    const signal = this.abortController.signal;
    let spoke = false;
    let turn: { turnId: string; text: string } | undefined;
    // Progress lines go on the speech stream only; they are not part of the answer or the turn's text.
    const timing = this.#owner.progress;
    const progress = timing
      ? new TurnProgress((text) => this.queue.put({ id, delta: { role: "assistant", content: text } }), Date.now, timing)
      : undefined;
    const ticker = progress && timing ? setInterval(() => progress.tick(), timing.tickMs) : undefined;
    try {
      for await (const event of this.#owner.brain.chat(message, this.#owner.conversationId, signal)) {
        if (event.type === "turn.started") {
          this.#owner.conversationId = event.conversationId;
          turn = { turnId: event.turnId, text: "" };
          this.#owner.recentTurns.push(turn);
          if (this.#owner.recentTurns.length > RECENT_TURNS) this.#owner.recentTurns.shift();
          if (event.model === "claude") progress?.claude(event.reason);
        } else if (event.type === "text.delta" && event.text) {
          if (turn) turn.text += event.text;
          spoke = true;
          progress?.answerText(event.text);
          this.queue.put({ id, delta: { role: "assistant", content: event.text } });
        } else if (event.type === "tool.call") {
          if (event.tool) progress?.toolDone(event.tool, event.ok ?? true, event.kind ?? null);
        } else if (event.type === "turn.finished") {
          progress?.finish();
          this.#owner.conversationId = event.conversationId;
          // An answer that never streamed (a refusal, an error, a Claude reply) is still read out.
          if (!spoke && event.answer) {
            this.queue.put({ id, delta: { role: "assistant", content: event.answer } });
            if (turn) turn.text = event.answer;
          }
        }
      }
    } catch (error) {
      if (signal.aborted) return;
      throw error;
    } finally {
      // Stop before the stream closes, so no progress line is ever put after the turn ended or I cut it off.
      progress?.finish();
      clearInterval(ticker);
    }
  }
}

const RECENT_TURNS = 5;
/** At most this long the next chat waits for a spoken-text report. */
export const SPOKEN_WAIT_MS = 2_000;

/** Spaces are left out when matching, as the brain does: rounds are joined without a break here, with one there. */
const withoutSpaces = (text: string) => text.replace(/\s+/g, "");

/** The newest turn whose streamed text starts with what was spoken. Nothing spoken, or no match: none. */
export function turnForSpoken(turns: ReadonlyArray<{ turnId: string; text: string }>, spoken: string): string | undefined {
  const heard = withoutSpaces(spoken);
  if (!heard) return undefined;
  for (let i = turns.length - 1; i >= 0; i--) {
    if (withoutSpaces(turns[i]!.text).startsWith(heard)) return turns[i]!.turnId;
  }
  return undefined;
}

/**
 * Handles the session's conversation_item_added events. When Majed cuts an answer
 * off, LiveKit adds the assistant message with only the text that was played and
 * `interrupted` set; that text goes to the brain, which shortens the stored answer
 * to it. Failures are logged by code only (never the text) and never end the call.
 */
export function createSpokenReporter(model: BrainLLM, brain: BrainClient, log: (line: string) => void) {
  return (item: unknown): Promise<void> => {
    if (!(item instanceof llm.ChatMessage) || item.role !== "assistant" || !item.interrupted) return Promise.resolve();
    const text = item.textContent ?? "";
    const turnId = turnForSpoken(model.recentTurns, text);
    if (!turnId) return Promise.resolve();
    // Set before anything is awaited, so a chat that starts right after this event already waits for it.
    const report = brain.spoken(turnId, text).catch((error: unknown) => {
      log(`spoken text not recorded: ${error instanceof BrainError ? error.code : "brain unreachable"}`);
    });
    model.pendingSpoken = report;
    void report.then(() => {
      if (model.pendingSpoken === report) model.pendingSpoken = undefined;
    });
    return report;
  };
}

const SAY_RATE = 24_000;

/** The `say -v` name for each language. Undefined means `say` uses the system voice. */
export type LiveVoices = Record<Language, string | undefined>;

/**
 * The voices the live conversation speaks with: VOICE_EN, VOICE_AR and VOICE_TR
 * (or their defaults), each at its best installed quality, exactly as the Mac
 * and phone voice picks them. Read once when the worker starts.
 */
export async function loadLiveVoices(env: Record<string, string | undefined>, run: Run): Promise<LiveVoices> {
  return pickVoices(await readInstalledVoices(run), loadVoiceNames((name) => env[name]));
}

/**
 * Text to speech with the macOS voices. Not streaming: the session
 * splits the answer into sentences and asks for one at a time. The audio is
 * published into the room, so the browser's echo cancellation hears it.
 */
export class SayTTS extends tts.TTS {
  label = "macos-say";
  readonly #exec: Run;
  readonly #voices: LiveVoices;

  constructor(exec: Run, voices: LiveVoices) {
    super(SAY_RATE, 1, { streaming: false });
    this.#exec = exec;
    this.#voices = voices;
  }

  synthesize(text: string, connOptions?: APIConnectOptions, abortSignal?: AbortSignal): tts.ChunkedStream {
    return new SayStream(text, this, this.#exec, this.#voices, connOptions, abortSignal);
  }

  stream(): tts.SynthesizeStream {
    throw new Error("SayTTS is not streaming; the session splits text into sentences");
  }
}

/** The `say` arguments for one sentence. The text goes in on stdin, never as an argument. */
export function sayArgs(text: string, outFile: string, voices: LiveVoices): string[] {
  const voice = voices[detectReplyLanguage(text)];
  return [...(voice ? ["-v", voice] : []), "--file-format=WAVE", `--data-format=LEI16@${SAY_RATE}`, "-o", outFile, "-f", "-"];
}

class SayStream extends tts.ChunkedStream {
  label = "macos-say";
  readonly #exec: Run;
  readonly #voices: LiveVoices;

  constructor(text: string, owner: SayTTS, exec: Run, voices: LiveVoices, connOptions?: APIConnectOptions, abortSignal?: AbortSignal) {
    super(text, owner, connOptions, abortSignal);
    this.#exec = exec;
    this.#voices = voices;
  }

  protected async run(): Promise<void> {
    const text = cleanForSpeech(this.inputText);
    if (!text) return;
    const dir = await mkdtemp(join(tmpdir(), "voice-live-"));
    try {
      const file = join(dir, "sentence.wav");
      await this.#exec("say", sayArgs(text, file, this.#voices), { stdin: text, timeoutMs: 30_000 });
      if (this.abortSignal.aborted) return;
      const pcm = wavPcm(new Uint8Array(await readFile(file)));
      const bytes = new AudioByteStream(SAY_RATE, 1, SAY_RATE / 10);
      const frames = [...bytes.write(pcm), ...bytes.flush()];
      const requestId = randomUUID();
      frames.forEach((frame, index) => this.queue.put({ requestId, segmentId: requestId, frame, final: index === frames.length - 1 }));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}
