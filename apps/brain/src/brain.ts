/**
 * One message in, one answer out: route it, run the model, log it.
 * The gateway does the safety work; this file wires it to the models, the
 * local store and the cloud log.
 */
import { randomUUID } from "node:crypto";
import {
  redactSecrets,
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
import { isOffloadCommand, type MemoryVerdict } from "./model-memory.js";
import { OllamaError, type OllamaClient } from "./ollama.js";
import { MAX_TOOL_CALLS, ollamaTools, runQwenTurn } from "./qwen-loop.js";
import { route, shouldThink } from "./router.js";
import type { ClaudeBudget } from "./usage.js";

/** How many earlier turns go back into the prompt. */
const HISTORY_TURNS = 10;

/** Majed's time zone, for "today" and every date the model writes. */
const TIME_ZONE = "Europe/Istanbul";

/**
 * The model has no clock: without this line Qwen writes dates in its training
 * year (2024). Sent fresh with every turn. For Qwen it goes on the user's turn,
 * never in the system prompt: the system prompt and the tool list must be the
 * same from one turn to the next, or Ollama re-reads all of it every time.
 */
export function clockNote(clock: string): string {
  return `[Note from the assistant's clock, not written by the user. ${clock}]`;
}

export function todayLine(now: Date): string {
  const when = new Intl.DateTimeFormat("en-GB", {
    timeZone: TIME_ZONE,
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(now);
  return `Right now it is ${when.replace(" at ", ", ")} in ${TIME_ZONE}. Use this for "today", "tomorrow", "this week" and every date you write. Never assume a different year.`;
}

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
  /** Looks at free memory for a model that is about to load. Without it nothing is checked. */
  memoryCheck?: (model: string) => Promise<MemoryVerdict>;
  now?: () => Date;
}

type Emit = (event: ChatEvent) => void;

export class Brain {
  readonly gateway: ToolGateway;
  /** The loaded tool packages. The API mounts any routes they bring. */
  readonly packages: readonly ToolPackage[];
  /** The latest doctor run, shown by GET /v1/status. */
  health: { checkedAt: string; checks: NamedResult[] } | null = null;

  private readonly live = new Map<string, Emit>();
  private readonly now: () => Date;

  constructor(private readonly deps: BrainDeps) {
    this.now = deps.now ?? (() => new Date());
    this.packages = deps.packages;
    this.gateway = new ToolGateway({
      packages: deps.packages,
      store: deps.store.drafts,
      now: this.now,
      onEvent: (event) => this.onGatewayEvent(event),
    });
  }

  /** The system prompt for a caller. It has no clock in it, so it is the same on every turn. */
  private systemPromptFor(role: Caller["role"]): string {
    return `${this.deps.systemPrompt}\n\n${
      role === "owner"
        ? "You are talking with Majed."
        : "You are talking with another Kagu OS admin, not Majed. Drafts still wait for Majed's approval."
    }`;
  }

  /**
   * Has Qwen read the system prompt and the tool list once, so the first real
   * question does not wait for it (about half a minute on this Mac). Ollama
   * remembers what it read for as long as the model stays loaded. Returns
   * false, and never throws, when Ollama cannot be reached.
   */
  async warmUp(): Promise<boolean> {
    const tools = ollamaTools(this.gateway, { userId: "warm-up", role: "owner" });
    try {
      await this.deps.ollama.chat({
        model: this.deps.qwenModel,
        messages: [
          { role: "system", content: this.systemPromptFor("owner") },
          { role: "user", content: "Hi." },
        ],
        ...(tools.length > 0 ? { tools } : {}),
        think: false,
        numCtx: this.deps.qwenNumCtx,
        maxTokens: 1,
      });
      return true;
    } catch {
      return false;
    }
  }

  /** Returns the conversation id to use. Throws if it belongs to another user. */
  openConversation(caller: Caller, conversationId: string | undefined): string {
    const id = conversationId ?? randomUUID();
    this.deps.store.openConversation(id, caller.userId, this.now().toISOString());
    return id;
  }

  /** `options.interrupted`: the client opted in to `interrupted` (see api.ts); without it a cut-off turn is stored as before. */
  async runTurn(caller: Caller, conversationId: string, request: ChatRequest, emit: Emit, signal: AbortSignal, options: { interrupted?: boolean } = {}): Promise<void> {
    const { store, cloud } = this.deps;
    const started = Date.now();
    const createdAt = this.now().toISOString();
    const routed = route(request.message);
    const turnId = randomUUID();
    // What was streamed so far, kept as the answer if the caller goes away mid-answer.
    // A tool call or draft between model rounds starts a new paragraph, so the rounds' text does not run together.
    let streamed = "";
    let newRound = false;
    const send = emit;
    emit = (event) => {
      if (event.type === "text.delta") {
        streamed = newRound && streamed.trim() ? `${streamed.trimEnd()}\n\n${event.text.trimStart()}` : streamed + event.text;
        newRound = false;
      } else if (event.type === "tool.call" || event.type === "draft.created") newRound = true;
      send(event);
    };
    const ctx: ToolContext = { caller, conversationId, turnId, model: routed.model, signal };
    const conversation = store.openConversation(conversationId, caller.userId, createdAt);
    const wasPrivate = conversation.private;
    // Privacy and taint belong to the conversation, not the turn: the model still sees what earlier
    // turns read, so a draft made now may quote it.
    const state = this.gateway.turnState(turnId);
    state.privateRead = wasPrivate;
    for (const source of conversation.taintedBy) state.untrustedSources.add(source);

    const earlier = store.turns(conversationId, HISTORY_TURNS);
    const history = earlier.map((t) => ({ request: t.request, answer: t.answer ?? "" }));
    // What the model gets. The stored request stays exactly what the caller wrote.
    const news = this.draftNews(conversationId, earlier.at(-1)?.createdAt);
    const message = news ? `${news}\n\n${routed.text}` : routed.text;
    const systemPrompt = this.systemPromptFor(caller.role);
    const clock = todayLine(this.now());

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
          ? isOffloadCommand(routed.text)
            ? await this.offload()
            : // Thinking depends on what the caller wrote, not on the note added above.
            // The note comes after what Majed wrote. Put first, an English note made Qwen answer Turkish questions in English.
            await this.askQwen(ctx, systemPrompt, `${message}\n\n${clockNote(clock)}`, history, shouldThink(routed.text, request.think), emit)
          : await this.askClaude(ctx, `${systemPrompt}\n\n${clock}`, message, history, emit);
    } catch (error) {
      outcome = { answer: explain(error, signal), stopReason: "error" };
    }
    if (options.interrupted && signal.aborted && outcome.stopReason === "error") outcome = { ...outcome, ...interrupted(streamed) };

    const isPrivate = wasPrivate || state.privateRead;
    store.updateConversation(conversationId, { private: isPrivate, taintedBy: [...state.untrustedSources] });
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
  private draftNews(conversationId: string, since: string | undefined): string | undefined {
    if (!since) return undefined;
    const lines = this.deps.store.decidedDrafts(conversationId, since).map((d) => {
      // Titles can carry text from a payload, so secrets are stripped. Error text is left out entirely:
      // it can echo tokens or outside text, and Majed sees it in the approvals inbox anyway.
      const what = `The draft "${redactSecrets(d.preview.title)}"`;
      if (d.status === "executed") return `- ${what} was approved and has run.`;
      if (d.status === "failed") return `- ${what} was approved but failed. Majed can see why in the approvals inbox.`;
      return `- ${what} was cancelled by Majed.`;
    });
    if (lines.length === 0) return undefined;
    return [
      "[Note from the assistant's own records, not written by the user. Since the last message:",
      ...lines,
      "Earlier answers in this conversation may now be out of date. Call a tool to check the current state.]",
    ].join("\n");
  }

  /** "offload now": takes Qwen out of memory at once. The next question loads it again. */
  private async offload(): Promise<{ answer: string; stopReason: StopReason }> {
    const { ollama, qwenModel } = this.deps;
    const loaded = await ollama.loadedModels();
    if (!loaded.some((m) => m === qwenModel || m === `${qwenModel}:latest`)) {
      return { answer: `${qwenModel} is not in memory, so there is nothing to free.`, stopReason: "answered" };
    }
    await ollama.unload(qwenModel);
    return { answer: `Done. ${qwenModel} is out of memory. The next question loads it again, which takes a few extra seconds.`, stopReason: "answered" };
  }

  private async askQwen(
    ctx: ToolContext,
    systemPrompt: string,
    message: string,
    history: Array<{ request: string; answer: string }>,
    think: boolean,
    emit: Emit,
  ): Promise<{ answer: string; stopReason: StopReason }> {
    // Only a model that is not loaded yet needs the check; one already in memory costs nothing more.
    if (this.deps.memoryCheck) {
      const model = this.deps.qwenModel;
      const loaded = (await this.deps.ollama.loadedModels().catch(() => [])).some((m) => m === model || m === `${model}:latest`);
      if (!loaded) {
        const verdict = await this.deps.memoryCheck(model);
        if (!verdict.ok) return { answer: verdict.message, stopReason: "error" };
      }
    }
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
    // The run counts from here, finished or not, so runs at the same time cannot pass the limit.
    const ticket = this.deps.budget.begin(ctx.turnId);
    if (!ticket.allowed) return { answer: ticket.message, stopReason: "claude_limit" };
    const { signal: _signal, ...context } = ctx;
    const run = this.deps.mcpRuns.open(context, MAX_TOOL_CALLS);
    let costUsd = 0;
    try {
      const result = await this.deps.claude.run({
        prompt: claudePrompt(history, message, ctx.caller.role),
        systemPrompt,
        mcp: { url: this.deps.mcpUrl, token: run.token },
        maxBudgetUsd: ticket.maxBudgetUsd,
        signal: ctx.signal,
        onDelta: (text) => emit({ type: "text.delta", text }),
        // Built-in tools such as WebSearch bypass the gateway, so their output is never wrapped.
        // Record it as outside text, so any draft made after it says so on the approval card.
        onBuiltinTool: () => this.gateway.turnState(ctx.turnId).untrustedSources.add("web"),
      });
      costUsd = result.costUsd;
      return {
        answer: result.answer,
        stopReason: result.ok ? "answered" : "error",
        costUsd: result.costUsd,
        claudeTurns: result.numTurns,
      };
    } finally {
      ticket.finish(costUsd);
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

/**
 * A turn cut off because the caller went away, as when Majed talks over the live
 * voice answer. The text already streamed stays the answer, so the next turn
 * knows what was said; the stop reason keeps it out of the error count.
 */
function interrupted(streamed: string): { answer: string; stopReason: StopReason } {
  // Thinking is never part of the answer, even when the cut came before its closing tag.
  const text = streamed.replace(/<think>[\s\S]*?(?:<\/think>|$)/g, "").trim();
  return { answer: text || "Stopped.", stopReason: "interrupted" };
}

function explain(error: unknown, signal: AbortSignal): string {
  if (signal.aborted) return "Stopped.";
  if (error instanceof OllamaError) {
    return `${error.message} You can still start your message with "ask Claude".`;
  }
  return `Something went wrong: ${error instanceof Error ? error.message : String(error)}`;
}
