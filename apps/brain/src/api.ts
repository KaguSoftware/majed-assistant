/**
 * The brain's HTTP API, version 1: every request and response shape.
 * The Kagu OS panel builds on this file. Changing it needs Majed's OK.
 *
 *   GET  /health                        liveness, no auth
 *   POST /v1/chat                       ChatRequest -> SSE stream of ChatEvent
 *   GET  /v1/conversations?q=&limit=     ConversationListResponse  (my own chats, newest first)
 *   GET  /v1/conversations/:id          ConversationResponse
 *   POST /v1/turns/:id/feedback         FeedbackRequest -> { ok: true }
 *   POST /v1/turns/:id/spoken           SpokenRequest -> SpokenResponse   (owner only; live voice)
 *   GET  /v1/drafts?status=pending      DraftListResponse        (owner only)
 *   GET  /v1/drafts/:id                 DraftResponse            (owner only)
 *   POST /v1/drafts/:id/approve         ApproveRequest -> DraftResponse   (owner only)
 *   POST /v1/drafts/:id/edit            EditRequest -> DraftResponse      (owner only)
 *   POST /v1/drafts/:id/cancel          CancelRequest -> DraftResponse    (owner only)
 *   GET  /v1/status                     StatusResponse
 *
 * Every /v1 route needs `Authorization: Bearer <token>`, where the token is
 * a Kagu OS login token of an admin, or the local token on this Mac.
 * Errors are `{ error: { code, message } }` with a matching HTTP status.
 */
import { DoctorResultSchema, DraftSchema, DraftStatusSchema, ModelSchema, ToolErrorCodeSchema } from "@assistant/mcp-server";
import { z } from "zod";

export const API_VERSION = 1;

// ── Chat ────────────────────────────────────────────────────────────────────

export const ChatRequestSchema = z.object({
  /** Omit to start a new conversation; its id comes back in `turn.started`. */
  conversationId: z.uuid().optional(),
  /** Typed text or a voice transcript. "ask Claude ..." routes to Claude. */
  message: z.string().trim().min(1).max(20_000),
  /** Force Qwen's thinking mode on or off. Default: on for long messages only. */
  think: z.boolean().optional(),
  /**
   * Voice clients (push-to-talk, wake phrase, live talk) share one conversation. "continue" with no
   * `conversationId` picks it up if I spoke in the last VOICE_CONTINUE_MINUTES (default 30), otherwise starts a
   * new one; "new" always starts a new one. Saying "new conversation" does the same as "new". Added 10 Dec.
   */
  voice: z.enum(["continue", "new"]).optional(),
  /**
   * How sure the Mac push-to-talk helper's recogniser was of `message` (added 15 Dec). `unsure` is the helper's
   * own verdict, `average` the mean word confidence, `words` the word count. A spoken approval that is unsure, or
   * averages below UNSURE_AVERAGE (voice-approval.ts), is refused and never reaches a model. Clients that do not
   * send it (the Kagu OS panel, the phone) behave exactly as before.
   */
  recognition: z
    .strictObject({
      unsure: z.boolean(),
      average: z.number().min(0).max(1),
      words: z.number().int().min(0),
    })
    .optional(),
});
export type ChatRequest = z.infer<typeof ChatRequestSchema>;
export type Recognition = NonNullable<ChatRequest["recognition"]>;

export const StopReasonSchema = z.enum([
  /** The model answered. */
  "answered",
  /** The 8 tool rounds were used up; the answer is from what it had. */
  "step_cap",
  /** Today's Claude limit is reached; `answer` says so and no model ran. */
  "claude_limit",
  /** Something failed; `answer` explains it in plain words. */
  "error",
  /**
   * The caller went away mid-answer (Majed talked over the live voice answer).
   * `answer` is the text streamed before that, or "Stopped." if there was none.
   * Opt-in: only a client that sends `X-Assistant-Stop-Reasons: interrupted`
   * gets it, on /v1/chat and /v1/conversations/:id. Everyone else gets `error`,
   * as before this value existed, so an older panel never sees it.
   */
  "interrupted",
]);
export type StopReason = z.infer<typeof StopReasonSchema>;

/** The request header a client sends to receive `interrupted`. Comma-separated stop reasons beyond the original four. */
export const STOP_REASONS_HEADER = "x-assistant-stop-reasons";

/** True when the header's value lists `interrupted`. */
export function acceptsInterrupted(header: string | undefined): boolean {
  return (header ?? "").split(",").some((part) => part.trim().toLowerCase() === "interrupted");
}

/** What a client sees: `interrupted` becomes `error` for one that has not opted in. */
export function stopReasonFor(stored: StopReason, interruptedOk: boolean): StopReason {
  return stored === "interrupted" && !interruptedOk ? "error" : stored;
}

/**
 * Server-sent events, in order: one `turn.started`, then any number of
 * `text.delta`, `tool.call` and `draft.created`, then exactly one
 * `turn.finished`. The SSE `event:` field is the `type`.
 */
export const ChatEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("turn.started"),
    turnId: z.uuid(),
    conversationId: z.uuid(),
    /** Which model is answering. Show it with the answer. */
    model: ModelSchema,
    reason: z.enum(["default", "asked", "task"]),
    /** True when this conversation already had answers before this turn, so the client can say "continuing". */
    continued: z.boolean().optional(),
  }),
  /** Text as it streams. Replace it with `turn.finished.answer` at the end. */
  z.object({ type: z.literal("text.delta"), text: z.string() }),
  z.object({
    type: z.literal("tool.call"),
    tool: z.string(),
    ok: z.boolean(),
    kind: z.enum(["read", "draft"]).nullable(),
    errorCode: ToolErrorCodeSchema.nullable(),
    durationMs: z.number(),
  }),
  /** A draft now waits in the approvals inbox. */
  z.object({ type: z.literal("draft.created"), draft: DraftSchema }),
  z.object({
    type: z.literal("turn.finished"),
    turnId: z.uuid(),
    conversationId: z.uuid(),
    model: ModelSchema,
    answer: z.string(),
    stopReason: StopReasonSchema,
    toolCalls: z.number().int(),
    durationMs: z.number(),
    /** Claude's cost for this turn as reported by Claude Code; null for Qwen. */
    costUsd: z.number().nullable(),
  }),
]);
export type ChatEvent = z.infer<typeof ChatEventSchema>;

export const ConversationResponseSchema = z.object({
  conversationId: z.uuid(),
  turns: z.array(
    z.object({
      turnId: z.uuid(),
      createdAt: z.iso.datetime(),
      model: ModelSchema,
      request: z.string(),
      answer: z.string(),
      stopReason: StopReasonSchema,
    }),
  ),
});
export type ConversationResponse = z.infer<typeof ConversationResponseSchema>;

/** My past chats, newest first, so the panel can list them and reopen any of them (added 10 Dec). */
export const ConversationListResponseSchema = z.object({
  conversations: z.array(
    z.object({
      conversationId: z.uuid(),
      /** The first thing I asked, cut to 80 characters. */
      title: z.string(),
      /** The last thing I asked, cut to 120 characters. */
      lastRequest: z.string(),
      startedAt: z.iso.datetime(),
      lastAt: z.iso.datetime(),
      turns: z.number().int(),
      /** The conversation push-to-talk and live talk currently continue. */
      voice: z.boolean(),
    }),
  ),
});
export type ConversationListResponse = z.infer<typeof ConversationListResponseSchema>;

/**
 * What live voice actually played of an answer Majed cut off. It must be how the
 * stored answer starts; the turn's answer becomes this text and its stop reason
 * `interrupted` (shown as `error` without the opt-in header). Owner only, the
 * latest turn of its conversation, within 10 minutes, once.
 */
export const SpokenRequestSchema = z.strictObject({ spoken: z.string().max(20_000) });
export const SpokenResponseSchema = z.object({ turnId: z.uuid(), answer: z.string(), stopReason: StopReasonSchema });
export type SpokenResponse = z.infer<typeof SpokenResponseSchema>;

export const FeedbackRequestSchema = z.object({
  rating: z.enum(["up", "down"]),
  note: z.string().trim().max(2_000).optional(),
});

// ── Drafts and approvals ────────────────────────────────────────────────────

export const DraftListQuerySchema = z.object({ status: DraftStatusSchema.optional() });
export const DraftListResponseSchema = z.object({ drafts: z.array(DraftSchema) });
export const DraftResponseSchema = z.object({ draft: DraftSchema });

/** `payloadHash` is the hash from the draft that was on screen when Majed pressed Approve. */
export const ApproveRequestSchema = z.object({ payloadHash: z.string().regex(/^[0-9a-f]{64}$/) });
/** The new payload, in the shape of the draft's current `payload`. */
export const EditRequestSchema = z.object({ payload: z.unknown() });
export const CancelRequestSchema = z.object({ reason: z.string().trim().max(500).optional() });

// ── Status ──────────────────────────────────────────────────────────────────

export const StatusResponseSchema = z.object({
  apiVersion: z.literal(API_VERSION),
  contractVersion: z.number().int(),
  role: z.enum(["owner", "admin"]),
  /** The tools this caller can use. */
  tools: z.array(z.object({ name: z.string(), kind: z.enum(["read", "draft"]) })),
  claude: z.object({
    allowed: z.boolean(),
    runs: z.number(),
    maxRuns: z.number(),
    costUsd: z.number(),
    maxUsd: z.number(),
  }),
  /** The latest `pnpm run doctor` run, for the panel's status line. Null before the first run. */
  health: z
    .object({
      checkedAt: z.iso.datetime(),
      checks: z.array(DoctorResultSchema.extend({ name: z.string() })),
    })
    .nullable(),
  /** Owner only; null for other admins. */
  pendingDrafts: z.number().int().nullable(),
});
export type StatusResponse = z.infer<typeof StatusResponseSchema>;

// ── Errors ──────────────────────────────────────────────────────────────────

export const ApiErrorSchema = z.object({
  error: z.object({
    code: z.enum([
      "unauthorized",
      "forbidden",
      "invalid_request",
      "not_found",
      "not_pending",
      "expired",
      "stale",
      "invalid_payload",
      "internal",
    ]),
    message: z.string(),
  }),
});
export type ApiErrorCode = z.infer<typeof ApiErrorSchema>["error"]["code"];
