import { z } from "zod";

/**
 * The two brain endpoints live voice needs, called over HTTP with the local
 * token like the push-to-talk helper does. Shapes mirror apps/brain/src/api.ts
 * and packages/voice/src/routes.ts; only the fields used here are checked.
 */
const TranscribeSchema = z.object({ text: z.string(), language: z.enum(["en", "ar", "tr"]) });
export type Transcript = z.infer<typeof TranscribeSchema>;

const ChatEventSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("turn.started"),
      turnId: z.uuid(),
      conversationId: z.uuid(),
      model: z.string().optional(),
      reason: z.string().optional(),
    })
    .loose(),
  z.object({ type: z.literal("text.delta"), text: z.string() }),
  z
    .object({
      type: z.literal("tool.call"),
      tool: z.string().optional(),
      ok: z.boolean().optional(),
      kind: z.enum(["read", "draft"]).nullable().optional(),
    })
    .loose(),
  z.object({ type: z.literal("draft.created") }).loose(),
  z.object({ type: z.literal("turn.finished"), conversationId: z.uuid(), answer: z.string() }).loose(),
]);
export type BrainChatEvent = z.infer<typeof ChatEventSchema>;

/** Mirrors STOP_REASONS_HEADER in apps/brain/src/api.ts (this package never imports the brain). */
export const STOP_REASONS_HEADER = "x-assistant-stop-reasons";

const SpokenResponseSchema = z.object({ turnId: z.uuid(), answer: z.string(), stopReason: z.string() });

const ErrorSchema = z.object({ error: z.object({ code: z.string(), message: z.string() }) });

export class BrainError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface BrainClient {
  transcribe(wav: Uint8Array, signal?: AbortSignal): Promise<Transcript>;
  /** Streams one turn. Aborting `signal` closes the stream, which makes the brain stop the turn. */
  chat(message: string, conversationId: string | undefined, signal: AbortSignal): AsyncGenerator<BrainChatEvent>;
  /** Tells the brain what was actually played of a turn Majed cut off, so it keeps only that. */
  spoken(turnId: string, text: string): Promise<void>;
}

export function createBrainClient(baseUrl: string, token: string, fetchImpl: typeof fetch = fetch): BrainClient {
  const headers = (contentType: string) => ({ authorization: `Bearer ${token}`, "content-type": contentType });

  const refusal = async (response: Response) => {
    const body = ErrorSchema.safeParse(await response.json().catch(() => undefined));
    return body.success
      ? new BrainError(response.status, body.data.error.code, body.data.error.message)
      : new BrainError(response.status, "http_error", `The brain answered ${response.status}`);
  };

  return {
    async transcribe(wav, signal) {
      const response = await fetchImpl(`${baseUrl}/v1/voice/transcribe`, {
        method: "POST",
        headers: headers("audio/wav"),
        body: wav,
        ...(signal ? { signal } : {}),
      });
      if (!response.ok) throw await refusal(response);
      return TranscribeSchema.parse(await response.json());
    },

    async spoken(turnId, text) {
      const response = await fetchImpl(`${baseUrl}/v1/turns/${encodeURIComponent(turnId)}/spoken`, {
        method: "POST",
        headers: { ...headers("application/json"), [STOP_REASONS_HEADER]: "interrupted" },
        body: JSON.stringify({ spoken: text.slice(0, 20_000) }),
        signal: AbortSignal.timeout(5_000),
      });
      if (!response.ok) throw await refusal(response);
      SpokenResponseSchema.parse(await response.json());
    },

    async *chat(message, conversationId, signal) {
      const response = await fetchImpl(`${baseUrl}/v1/chat`, {
        method: "POST",
        // Opts in to the brain's `interrupted` stop reason: talking over an answer keeps what was already said.
        headers: { ...headers("application/json"), [STOP_REASONS_HEADER]: "interrupted" },
        // "continue": live talk joins the same voice conversation as push-to-talk (the brain keeps it 30 minutes).
        body: JSON.stringify(conversationId ? { message, conversationId, voice: "continue" } : { message, voice: "continue" }),
        signal,
      });
      if (!response.ok) throw await refusal(response);
      if (!response.body) throw new BrainError(response.status, "no_body", "The brain sent no stream");
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let pending = "";
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          pending += value;
          let end: number;
          while ((end = pending.indexOf("\n\n")) >= 0) {
            const event = parseSseEvent(pending.slice(0, end));
            pending = pending.slice(end + 2);
            if (event) yield event;
          }
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
    },
  };
}

/** One SSE block: the `data:` lines joined. Unknown or malformed events are skipped, never trusted. */
export function parseSseEvent(block: string): BrainChatEvent | undefined {
  const data = block
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trimStart())
    .join("\n");
  if (!data) return undefined;
  try {
    const parsed = ChatEventSchema.safeParse(JSON.parse(data));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}
