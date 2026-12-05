/**
 * The cloud log: one row per request, answer, tool call, draft event, rating
 * and Claude run, in `assistant.log` in the Kagu OS Supabase project.
 *
 * This file is the privacy boundary. Rows are built only by the functions
 * below, and they follow three rules:
 *   1. A row from a private turn or a private draft carries no text at all.
 *   2. Tool inputs and outputs and draft payloads never leave this Mac,
 *      private or not. The row keeps a `local_ref` to the SQLite record.
 *   3. `meta` holds numbers, flags and short fixed labels, never free text.
 */
import type { Draft, GatewayEvent, HostServices, Model } from "@assistant/mcp-server";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { LocalStore } from "./local-store.js";

const MetaValue = z.union([z.number(), z.boolean(), z.null(), z.string().max(64), z.array(z.string().max(64)).max(20)]);

export const CloudLogRowSchema = z
  .object({
    id: z.uuid(),
    created_at: z.iso.datetime(),
    /** Who asked. The row's owner (`user_id`) is filled in by the database from the session. */
    actor_id: z.string(),
    conversation_id: z.string().nullable(),
    turn_id: z.string().nullable(),
    kind: z.enum([
      "request",
      "answer",
      "tool_call",
      "draft_created",
      "draft_edited",
      "draft_approved",
      "draft_executed",
      "draft_failed",
      "draft_cancelled",
      "draft_expired",
      "feedback",
      "claude_run",
    ]),
    model: z.enum(["qwen", "claude"]).nullable(),
    tool: z.string().max(64).nullable(),
    private: z.boolean(),
    text: z.string().nullable(),
    meta: z.record(z.string(), MetaValue),
    /** Where the full record is in the local SQLite file, e.g. "turns/<id>". */
    local_ref: z.string().max(100),
  })
  .refine((row) => !row.private || row.text === null, { message: "a private row must not carry text" });
export type CloudLogRow = z.infer<typeof CloudLogRowSchema>;

interface TurnInfo {
  turnId: string;
  conversationId: string;
  actorId: string;
  model: Model;
  private: boolean;
  at: string;
}

function row(fields: Omit<CloudLogRow, "id">): CloudLogRow {
  // Parsing here means a row that breaks the rules throws before it is queued.
  return CloudLogRowSchema.parse({ id: randomUUID(), ...fields });
}

export function requestRow(turn: TurnInfo, request: string, routeReason: string): CloudLogRow {
  return row({
    created_at: turn.at,
    actor_id: turn.actorId,
    conversation_id: turn.conversationId,
    turn_id: turn.turnId,
    kind: "request",
    model: turn.model,
    tool: null,
    private: turn.private,
    text: turn.private ? null : request,
    meta: { route_reason: routeReason, chars: request.length },
    local_ref: `turns/${turn.turnId}`,
  });
}

export function answerRow(
  turn: TurnInfo,
  answer: string,
  stats: { stopReason: string; toolCalls: number; durationMs: number; costUsd: number | undefined },
): CloudLogRow {
  return row({
    created_at: turn.at,
    actor_id: turn.actorId,
    conversation_id: turn.conversationId,
    turn_id: turn.turnId,
    kind: "answer",
    model: turn.model,
    tool: null,
    private: turn.private,
    text: turn.private ? null : answer,
    meta: {
      stop_reason: stats.stopReason,
      tool_calls: stats.toolCalls,
      duration_ms: stats.durationMs,
      cost_usd: stats.costUsd ?? null,
      chars: answer.length,
    },
    local_ref: `turns/${turn.turnId}`,
  });
}

export function toolCallRow(event: Extract<GatewayEvent, { type: "tool_call" }>, at: string): CloudLogRow {
  return row({
    created_at: at,
    actor_id: event.ctx.caller.userId,
    conversation_id: event.ctx.conversationId,
    turn_id: event.ctx.turnId,
    kind: "tool_call",
    model: event.ctx.model,
    // Only names of real tools: an unknown name is model-written text.
    tool: event.result.ok || event.result.error.code !== "unknown_tool" ? event.tool.slice(0, 64) : null,
    private: event.privacy === "private",
    text: null,
    meta: {
      ok: event.result.ok,
      result_kind: event.result.ok ? event.result.kind : null,
      error_code: event.result.ok ? null : event.result.error.code,
      duration_ms: event.durationMs,
    },
    local_ref: `tool_calls/${event.ctx.turnId}`,
  });
}

export function draftRow(type: Exclude<GatewayEvent["type"], "tool_call">, draft: Draft, at: string): CloudLogRow {
  const isPrivate = draft.privacy === "private";
  return row({
    created_at: at,
    actor_id: draft.decidedBy ?? draft.createdBy.userId,
    conversation_id: draft.createdBy.conversationId,
    turn_id: draft.createdBy.turnId,
    kind: type,
    model: draft.createdBy.model,
    tool: draft.tool,
    private: isPrivate,
    // The title only, and only for non-private drafts. Never the body or the payload.
    text: isPrivate ? null : draft.preview.title,
    meta: {
      status: draft.status,
      edited: draft.originalPayload !== undefined,
      tainted_by: draft.taintedBy.map((s) => s.slice(0, 64)),
    },
    local_ref: `drafts/${draft.id}`,
  });
}

export function feedbackRow(turn: TurnInfo, rating: "up" | "down", note: string | undefined): CloudLogRow {
  return row({
    created_at: turn.at,
    actor_id: turn.actorId,
    conversation_id: turn.conversationId,
    turn_id: turn.turnId,
    kind: "feedback",
    model: turn.model,
    tool: null,
    private: turn.private,
    text: turn.private ? null : (note ?? null),
    meta: { rating },
    local_ref: `feedback/${turn.turnId}`,
  });
}

export function claudeRunRow(turn: TurnInfo, costUsd: number, numTurns: number): CloudLogRow {
  return row({
    created_at: turn.at,
    actor_id: turn.actorId,
    conversation_id: turn.conversationId,
    turn_id: turn.turnId,
    kind: "claude_run",
    model: "claude",
    tool: null,
    private: turn.private,
    text: null,
    meta: { cost_usd: costUsd, num_turns: numTurns },
    local_ref: `claude_usage/${turn.turnId}`,
  });
}

// ── Sending ─────────────────────────────────────────────────────────────────

export interface CloudLogSink {
  /** Resolves when the rows are stored. Throws to have them retried later. */
  send(rows: CloudLogRow[]): Promise<void>;
}

/** Writes to `assistant.log` through PostgREST, signed in as Majed. */
export function supabaseCloudLog(options: {
  url: string;
  anonKey: string;
  kaguos: HostServices["kaguos"];
  fetch?: typeof fetch;
}): CloudLogSink {
  const doFetch = options.fetch ?? fetch;
  return {
    async send(rows) {
      const response = await doFetch(`${options.url}/rest/v1/log?on_conflict=id`, {
        method: "POST",
        headers: {
          apikey: options.anonKey,
          authorization: `Bearer ${await options.kaguos.accessToken()}`,
          "content-type": "application/json",
          "content-profile": "assistant",
          prefer: "resolution=ignore-duplicates,return=minimal",
        },
        body: JSON.stringify(rows),
      });
      if (!response.ok) throw new Error(`cloud log: Supabase returned ${response.status}`);
    },
  };
}

/**
 * Queues rows in the local outbox and sends them in the background, so a
 * turn never waits on Supabase and nothing is lost while it is unreachable.
 */
export class CloudLog {
  private flushing: Promise<void> | undefined;

  constructor(
    private readonly store: LocalStore,
    private readonly sink: CloudLogSink | undefined,
    private readonly now: () => Date = () => new Date(),
  ) {}

  write(...rows: CloudLogRow[]): void {
    const at = this.now().toISOString();
    for (const r of rows) this.store.enqueueCloud(CloudLogRowSchema.parse(r), at);
    void this.flush().catch(() => {});
  }

  /** Sends what is queued. Safe to call often; calls made while one runs share it. */
  flush(): Promise<void> {
    if (!this.sink) return Promise.resolve();
    this.flushing ??= this.drain(this.sink).finally(() => {
      this.flushing = undefined;
    });
    return this.flushing;
  }

  private async drain(sink: CloudLogSink): Promise<void> {
    for (;;) {
      const batch = this.store.pendingCloud(100);
      if (batch.length === 0) return;
      // Re-checked on the way out: only rows that still pass the schema are sent.
      await sink.send(batch.map((b) => CloudLogRowSchema.parse(b.row)));
      this.store.markCloudSent(
        batch.map((b) => b.id),
        this.now().toISOString(),
      );
    }
  }
}
