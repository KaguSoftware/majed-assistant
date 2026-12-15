import type { Caller, Logger } from "@assistant/mcp-server";
import { z } from "zod";
import type { VoiceConfig } from "./config.js";
import { LanguageSchema } from "./language.js";
import type { Synthesizer } from "./speak.js";
import { StepTimer, TimingsRequestSchema, logTimings } from "./timing.js";
import { MAX_AUDIO_BYTES, VoiceError, type Transcriber } from "./transcribe.js";

/** A route is a method, a path under /v1/voice and a handler on web-standard types, so nothing here depends on the brain's web framework. */
export interface VoiceRoute {
  method: "POST";
  path: string;
  handle(request: Request, caller: Caller): Promise<Response>;
}

export const SpeakRequestSchema = z.object({ text: z.string().min(1).max(2000), language: LanguageSchema.optional() });
export const TranscribeResponseSchema = z.object({ text: z.string(), language: LanguageSchema, durationMs: z.number().int().min(0) });

const AUDIO_TYPES = new Set(["audio/m4a", "audio/x-m4a", "audio/mp4", "audio/webm", "audio/wav", "audio/x-wav", "audio/wave"]);

const json = (status: number, code: string, message: string) => Response.json({ error: { code, message } }, { status });

const ERROR_STATUS: Record<VoiceError["code"], number> = {
  too_long: 413,
  unsupported_language: 422,
  bad_audio: 422,
  no_speech: 422,
  engine_failed: 500,
};

/** Reads a request body, stopping as soon as it passes `limit` bytes. Returns undefined when it is too big. */
export async function readAtMost(request: Request, limit: number): Promise<Uint8Array | undefined> {
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const pieces: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => undefined);
      return undefined;
    }
    pieces.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const piece of pieces) {
    out.set(piece, at);
    at += piece.byteLength;
  }
  return out;
}

/** Body caps for the JSON endpoints. The longest reply (2,000 characters, every one escaped as \uXXXX) is about 12 KB. */
export const SPEAK_BODY_LIMIT = 64 * 1024;
export const TIMINGS_BODY_LIMIT = 16 * 1024;

const TOO_BIG = Symbol("too big");

/** Reads a JSON body of at most `limit` bytes. TOO_BIG when it is over; undefined when it is not JSON. */
async function readJsonAtMost(request: Request, limit: number): Promise<unknown> {
  const bytes = await readAtMost(request, limit).catch(() => new Uint8Array());
  if (!bytes) return TOO_BIG;
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return undefined;
  }
}

export interface VoiceEngines {
  transcribe: Transcriber;
  /** The Whisper glossary for this clip, from the vocabulary file. Never throws; undefined means no prompt. */
  glossary?: () => Promise<string | undefined>;
  speak: Synthesizer;
}

export function createVoiceRoutes(config: Pick<VoiceConfig, "access">, engines: VoiceEngines, log?: Pick<Logger, "info">): VoiceRoute[] {
  /** The one place VOICE_ACCESS is checked, for both endpoints. */
  const allowed = (caller: Caller) => config.access === "admin" || caller.role === "owner";
  const guard = (handler: (request: Request) => Promise<Response>) => async (request: Request, caller: Caller) => {
    if (!allowed(caller)) return json(403, "forbidden", "Voice is limited to Majed.");
    try {
      return await handler(request);
    } catch (error) {
      if (error instanceof VoiceError) return json(ERROR_STATUS[error.code], error.code, error.message);
      return json(500, "engine_failed", "Voice failed.");
    }
  };

  return [
    {
      method: "POST",
      path: "/v1/voice/transcribe",
      handle: guard(async (request) => {
        const type = (request.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
        if (!AUDIO_TYPES.has(type)) return json(415, "unsupported_media", "Send audio/m4a, audio/mp4, audio/webm or audio/wav.");
        const declared = Number(request.headers.get("content-length") ?? 0);
        if (declared > MAX_AUDIO_BYTES) return json(413, "too_long", "Audio is over 10 MB.");
        // Content-Length can be missing or wrong, so the cap is also enforced while the body is read.
        const audio = await readAtMost(request, MAX_AUDIO_BYTES);
        if (!audio) return json(413, "too_long", "Audio is over 10 MB.");
        const hintParam = new URL(request.url).searchParams.get("language");
        const hint = hintParam === null ? undefined : LanguageSchema.safeParse(hintParam);
        if (hint && !hint.success) return json(422, "unsupported_language", "language must be en, ar or tr.");
        const timer = new StepTimer();
        const transcript = await timer.time("total", async () => {
          // An Arabic or Turkish clip never gets the glossary, so the file is not even read for it. A reload shows as the "glossary" step.
          const read = engines.glossary;
          const wantsGlossary = read && hint?.data !== "ar" && hint?.data !== "tr";
          const glossary = wantsGlossary ? await timer.time("glossary", async () => read().catch(() => undefined)) : undefined;
          return engines.transcribe(audio, hint?.data, timer, glossary);
        });
        logTimings(log, "phone transcribe", timer.steps());
        return Response.json(TranscribeResponseSchema.parse(transcript));
      }),
    },
    {
      method: "POST",
      path: "/v1/voice/speak",
      handle: guard(async (request) => {
        const body = await readJsonAtMost(request, SPEAK_BODY_LIMIT);
        if (body === TOO_BIG) return json(413, "too_long", "The request is over 64 KB.");
        const parsed = SpeakRequestSchema.safeParse(body);
        if (!parsed.success) return json(400, "invalid_request", z.prettifyError(parsed.error));
        const timer = new StepTimer();
        const speech = await timer.time("total", () => engines.speak(parsed.data.text, parsed.data.language, timer));
        logTimings(log, "phone speak", timer.steps());
        return new Response(Buffer.from(speech.audio), { headers: { "content-type": "audio/mp4", "x-voice-language": speech.language } });
      }),
    },
    {
      // The Mac helper and live voice report where a question's time went. Step names and numbers only.
      method: "POST",
      path: "/v1/voice/timings",
      handle: guard(async (request) => {
        const body = await readJsonAtMost(request, TIMINGS_BODY_LIMIT);
        if (body === TOO_BIG) return json(413, "too_long", "The request is over 16 KB.");
        const parsed = TimingsRequestSchema.safeParse(body);
        if (!parsed.success) return json(400, "invalid_request", z.prettifyError(parsed.error));
        logTimings(log, parsed.data.source, parsed.data.steps, parsed.data.engine ? { engine: parsed.data.engine } : {});
        return Response.json({ ok: true });
      }),
    },
  ];
}
