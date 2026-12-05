/**
 * One message in, one answer out: route it, run the model, log it.
 * The gateway does the safety work; this file wires it to the models, the
 * local store and the cloud log.
 */
import { randomUUID } from "node:crypto";
import {
  ToolGateway,
  type Caller,
  type Draft,
  type GatewayEvent,
  type ToolContext,
  type ToolPackage,
} from "@assistant/mcp-server";
import type { ChatEvent, ChatRequest, StopReason } from "./api.js";
import { claudePrompt, type ClaudeCode } from "./claude-code.js";
import { answerRow, claudeRunRow, draftRow, feedbackRow, requestRow, toolCallRow, type CloudLog } from "./cloud-log.js";
import type { NamedResult } from "./doctor.js";
import type { LocalStore } from "./local-store.js";
import type { McpRuns } from "./mcp-http.js";
import { OllamaError, type OllamaClient } from "./ollama.js";
import { MAX_TOOL_ROUNDS, runQwenTurn } from "./qwen-loop.js";
import { route, shouldThink } from "./router.js";
import type { ClaudeBudget } from "./usage.js";

/** How many earlier turns go back into the prompt. */
const HISTORY_TURNS = 10;

export interface BrainDeps {
  packages: readonly ToolPackage[];
  store: LocalStore;
  cloud: CloudLog;
  ollama: OllamaClient;
  claude: ClaudeCode;
  budget: ClaudeBudget;
  mcpRuns: McpRuns;
  /** Where Claude Code reaches the brain's MCP endpoint. */
  mcpUrl: string;
  systemPrompt: string;
  qwenModel: string;
  qwenNumCtx: number;
  now?: () => Date;
}

type Emit = (event: ChatEvent) => void;

export class Brain {
  readonly gateway: ToolGateway;
  /** The latest doctor run, shown by GET /v1/status. */
  health: { checkedAt: string; checks: NamedResult[] } | null = null;

  private readonly live = new Map<string, Emit>();
  private readonly now: () => Date;

  constructor(private readonly deps: BrainDeps) {
    this.now = deps.now ?? (() => new Date());
    this.gateway = new ToolGateway({
      packages: deps.packages,
      store: deps.store.drafts,
      now: this.now,
      onEvent: (event) => this.onGatewayEvent(event),
    });
  }

  /** Returns the conversation id to use. Throws if it belongs to another user. */
  openConversation(caller: Caller, conversationId: string | undefined): string {
    const id = conversationId ?? randomUUID();
    this.deps.store.openConversation(id, caller.userId, this.now().toISOString());
    return id;
  }

  async runTurn(caller: Caller, conversationId: string, request: ChatRequest, emit: Emit, signal: AbortSignal): Promise<void> {
    const { store, cloud } = this.deps;
    const started = Date.now();
    const createdAt = this.now().toISOString();
    const routed = route(request.message);
    const turnId = randomUUID();
    const ctx: ToolContext = { caller, conversationId, turnId, model: routed.model, signal };
    const wasPrivate = store.openConversation(conversationId, caller.userId, createdAt).private;
    const earlier = store.turns(conversationId, HISTORY_TURNS);
    const history = earlier.map((t) => ({ request: t.request, answer: t.answer ?? "" }));
    // What the model gets. The stored request stays exactly what the caller wrote.
    const news = await this.draftNews(conversationId, earlier.at(-1)?.createdAt);
    const message = news ? `${news}\n\n${routed.text}` : routed.text;
    const systemPrompt = `${this.deps.systemPrompt}\n\n${
      caller.role === "owner"
        ? "You are talking with Majed."
        : "You are talking with another Kagu OS admin, not Majed. Drafts still wait for Majed's approval."
    }`;

    store.startTurn({
      id: turnId,
      conversationId,
      userId: caller.userId,
      createdAt,
      model: routed.model,
      routeReason: routed.reason,
      request: request.message,
    });
    this.live.set(turnId, emit);
    emit({ type: "turn.started", turnId, conversationId, model: routed.model, reason: routed.reason });

    let outcome: { answer: string; stopReason: StopReason; costUsd?: number; claudeTurns?: number };
    try {
      outcome =
        routed.model === "qwen"
          ? // Thinking depends on what the caller wrote, not on the note added above.
            await this.askQwen(ctx, systemPrompt, message, history, shouldThink(routed.text, request.think), emit)
          : await this.askClaude(ctx, systemPrompt, message, history, emit);
    } catch (error) {
      outcome = { answer: explain(error, signal), stopReason: "error" };
    }

    const state = this.gateway.turnState(turnId);
    const isPrivate = wasPrivate || state.privateRead;
    if (isPrivate) store.markConversationPrivate(conversationId);
    const durationMs = Date.now() - started;
    const finishedAt = this.now().toISOString();

    store.finishTurn({
      id: turnId,
      finishedAt,
      answer: outcome.answer,
      stopReason: outcome.stopReason,
      private: isPrivate,
      toolCalls: state.calls,
      durationMs,
      costUsd: outcome.costUsd,
    });
    const info = { turnId, conversationId, actorId: caller.userId, model: routed.model, private: isPrivate, at: finishedAt };
    cloud.write(
      requestRow({ ...info, at: createdAt }, request.message, routed.reason),
      answerRow(info, outcome.answer, {
        stopReason: outcome.stopReason,
        toolCalls: state.calls,
        durationMs,
        costUsd: outcome.costUsd,
      }),
      ...(outcome.claudeTurns === undefined ? [] : [claudeRunRow(info, outcome.costUsd ?? 0, outcome.claudeTurns)]),
    );

    emit({
      type: "turn.finished",
      turnId,
      conversationId,
      model: routed.model,
      answer: outcome.answer,
      stopReason: outcome.stopReason,
      toolCalls: state.calls,
      durationMs,
      costUsd: outcome.costUsd ?? null,
    });
    this.live.delete(turnId);
    this.gateway.endTurn(turnId);
  }

  /**
   * What happened to this conversation's drafts since its last turn. Without
   * it the model only has its own earlier "it is waiting for approval" and
   * repeats that after Majed has already approved.
   */
  private async draftNews(conversationId: string, since: string | undefined): Promise<string | undefined> {
    if (!since) return undefined;
    const lines = (await this.gateway.listDrafts())
      .filter((d) => d.createdBy.conversationId === conversationId && d.decidedAt !== undefined && d.decidedAt > since)
      .map((d) => {
        const what = `The draft "${d.preview.title}"`;
        if (d.status === "executed") return `- ${what} was approved and has run.`;
        if (d.status === "failed") return `- ${what} was approved but failed: ${d.error ?? "unknown error"}`;
        if (d.status === "cancelled") return `- ${what} was cancelled by Majed.`;
        return `- ${what} was approved and is running.`;
      });
    if (lines.length === 0) return undefined;
    return [
      "[Note from the assistant's own records, not written by the user. Since the last message:",
      ...lines,
      "Earlier answers in this conversation may now be out of date. Call a tool to check the current state.]",
    ].join("\n");
  }

  private async askQwen(
    ctx: ToolContext,
    systemPrompt: string,
    message: string,
    history: Array<{ request: string; answer: string }>,
    think: boolean,
    emit: Emit,
  ): Promise<{ answer: string; stopReason: StopReason }> {
    const result = await runQwenTurn({
      ollama: this.deps.ollama,
      gateway: this.gateway,
      model: this.deps.qwenModel,
      numCtx: this.deps.qwenNumCtx,
      systemPrompt,
      history,
      message,
      think,
      ctx,
      onDelta: (text) => emit({ type: "text.delta", text }),
    });
    return { answer: result.answer, stopReason: result.stopReason };
  }

  private async askClaude(
    ctx: ToolContext,
    systemPrompt: string,
    message: string,
    history: Array<{ request: string; answer: string }>,
    emit: Emit,
  ): Promise<{ answer: string; stopReason: StopReason; costUsd?: number; claudeTurns?: number }> {
    const budget = this.deps.budget.status();
    if (!budget.allowed) {
      return { answer: budget.message ?? "Today's Claude limit is reached.", stopReason: "claude_limit" };
    }
    const { signal: _signal, ...context } = ctx;
    const run = this.deps.mcpRuns.open(context, MAX_TOOL_ROUNDS);
    try {
      const result = await this.deps.claude.run({
        prompt: claudePrompt(history, message),
        systemPrompt,
        mcp: { url: this.deps.mcpUrl, token: run.token },
        maxBudgetUsd: Math.max(0.01, this.deps.budget.remainingUsd()),
        signal: ctx.signal,
        onDelta: (text) => emit({ type: "text.delta", text }),
      });
      // Every run that started counts against today's limit, finished or not.
      this.deps.budget.record(ctx.turnId, result.costUsd);
      return {
        answer: result.answer,
        stopReason: result.ok ? "answered" : "error",
        costUsd: result.costUsd,
        claudeTurns: result.numTurns,
      };
    } finally {
      run.close();
    }
  }

  // ── Drafts, feedback, history ─────────────────────────────────────────────

  addFeedback(caller: Caller, turnId: string, rating: "up" | "down", note: string | undefined): boolean {
    const turn = this.deps.store.getTurn(turnId);
    if (!turn || turn.userId !== caller.userId) return false;
    const at = this.now().toISOString();
    this.deps.store.addFeedback({ turnId, userId: caller.userId, rating, note, at });
    this.deps.cloud.write(
      feedbackRow(
        { turnId, conversationId: turn.conversationId, actorId: caller.userId, model: turn.model, private: turn.private, at },
        rating,
        note,
      ),
    );
    return true;
  }

  conversation(caller: Caller, conversationId: string) {
    if (this.deps.store.conversationOwner(conversationId) !== caller.userId) return undefined;
    return this.deps.store.turns(conversationId);
  }

  claudeBudget() {
    return this.deps.budget.status();
  }

  // ── Logging what the gateway did ──────────────────────────────────────────

  private onGatewayEvent(event: GatewayEvent): void {
    const at = this.now().toISOString();
    const { store, cloud } = this.deps;
    if (event.type === "tool_call") {
      const { result } = event;
      // Full input and output stay in the local SQLite file.
      store.recordToolCall({
        turnId: event.ctx.turnId,
        at,
        tool: event.tool,
        ok: result.ok,
        errorCode: result.ok ? undefined : result.error.code,
        privacy: event.privacy,
        input: event.input,
        output: result.ok ? (result.kind === "read" ? result.output : { draftId: result.draft.id }) : result.error,
        durationMs: event.durationMs,
      });
      cloud.write(toolCallRow(event, at));
      this.live.get(event.ctx.turnId)?.({
        type: "tool.call",
        tool: event.tool,
        ok: result.ok,
        kind: result.ok ? result.kind : null,
        errorCode: result.ok ? null : result.error.code,
        durationMs: event.durationMs,
      });
      return;
    }
    const draft: Draft = event.draft;
    store.recordDraftEvent({ draftId: draft.id, type: event.type, at, byUser: event.by?.userId, draft });
    cloud.write(draftRow(event.type, draft, at));
    if (event.type === "draft_created") {
      this.live.get(draft.createdBy.turnId)?.({ type: "draft.created", draft });
    }
  }
}

function explain(error: unknown, signal: AbortSignal): string {
  if (signal.aborted) return "Stopped.";
  if (error instanceof OllamaError) {
    return `${error.message} You can still start your message with "ask Claude".`;
  }
  return `Something went wrong: ${error instanceof Error ? error.message : String(error)}`;
}
