/**
 * One message in, one answer out: route it, run the model, log it.
 * The gateway does the safety work; this file wires it to the models, the
 * local store and the cloud log.
 */
import { randomUUID } from "node:crypto";
import {
  ApprovalError,
  redactSecrets,
  ToolGateway,
  type Caller,
  type Draft,
  type GatewayEvent,
  type ToolContext,
  type ToolPackage,
} from "@assistant/mcp-server";
import type { ChatEvent, ChatRequest, Recognition, StopReason } from "./api.js";
import { claudePrompt, type ClaudeCode } from "./claude-code.js";
import { answerRow, claudeRunRow, draftRow, feedbackRow, requestRow, toolCallRow, type CloudLog } from "./cloud-log.js";
import type { NamedResult } from "./doctor.js";
import type { LocalStore, StoredTurn } from "./local-store.js";
import { feedbackSavedAnswer, parseFeedbackCommand, type FeedbackCommand } from "./feedback-command.js";
import { VOICE_CONTINUE_MS, isNewConversationCommand } from "./voice-session.js";
import {
  claimsDraft,
  isApprovalCommand,
  inApprovalLanguage,
  isUnsureApprovalLine,
  isUnsureRecognition,
  NO_DRAFT_CORRECTION,
  NOTHING_TO_APPROVE,
  RESTARTED_SINCE_REFUSAL,
  UNSURE_APPROVAL,
  VOICE_APPROVAL_WINDOW_MS,
} from "./voice-approval.js";
import type { McpRuns } from "./mcp-http.js";
import { isOffloadCommand, type MemoryVerdict } from "./model-memory.js";
import { OllamaError, type OllamaClient } from "./ollama.js";
import { hasNoThinking, MAX_TOOL_CALLS, ollamaTools, runQwenTurn } from "./qwen-loop.js";
import { buildTurnContext } from "./context-packet.js";
import type { Person, PeopleSource } from "./people.js";
import { fixHeardTerms, type Term } from "./terms.js";
import { needsReasoning, route, shouldThink } from "./router.js";
import { consoleLog } from "./host.js";
import { recordSpoken, type SpokenResult } from "./spoken.js";
import { asksWhatsNew } from "./time-words.js";
import type { ClaudeBudget } from "./usage.js";

/** How many earlier turns go back into the prompt. */
const HISTORY_TURNS = 10;

/** How long the accounts lines from the tool packages are reused, and how long one package may take. */
const ACCOUNTS_CACHE_MS = 10 * 60_000;
const ACCOUNTS_TIMEOUT_MS = 1_500;
/** The one cache of the people directory: an edit in the panel shows within two minutes. */
const PEOPLE_CACHE_MS = 2 * 60_000;
/** How long the first turn after start waits for the directory and accounts before going on without them. */
const FIRST_LOAD_WAIT_MS = 200;
/** A directory or accounts load slower than this counts as failed, so a draft never waits longer for it. */
const LOAD_TIMEOUT_MS = 3_000;
const LOAD_RETRY_MS = 30_000;

/**
 * A value loaded in the background: `get` answers at once with what is cached and starts a refresh when it
 * is stale. Only before the first load finishes does it wait, and then at most `waitMs`.
 */
export class BackgroundValue<T> {
  private value: T;
  private loadedAt: number | undefined;
  private loading: Promise<void> | undefined;
  /** Bumped per load, so a load given up on can never overwrite a later one. */
  private attempt = 0;

  constructor(
    private readonly load: () => Promise<T>,
    initial: T,
    private readonly ttlMs: number,
    private readonly waitMs = FIRST_LOAD_WAIT_MS,
    /** A load that takes longer counts as failed (a token refresh or Supabase call can hang). */
    private readonly loadTimeoutMs = LOAD_TIMEOUT_MS,
    /** After a failed load, how soon the next one is tried. */
    private readonly retryMs = LOAD_RETRY_MS,
  ) {
    this.value = initial;
  }

  async get(): Promise<T> {
    const loading = this.refreshIfStale();
    if (this.loadedAt === undefined && loading) {
      await Promise.race([loading, new Promise((resolve) => setTimeout(resolve, this.waitMs).unref())]);
    }
    return this.value;
  }

  /** The value once the first load has finished, loaded or failed. After that, at once. */
  async ready(): Promise<T> {
    const loading = this.refreshIfStale();
    if (this.loadedAt === undefined && loading) await loading;
    return this.value;
  }

  private refreshIfStale(): Promise<void> | undefined {
    const stale = this.loadedAt === undefined || Date.now() - this.loadedAt >= this.ttlMs;
    if (stale && !this.loading) {
      const attempt = ++this.attempt;
      const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error("load timed out")), this.loadTimeoutMs).unref());
      this.loading = Promise.race([this.load(), timeout])
        .then((v) => {
          if (attempt !== this.attempt) return;
          this.value = v;
          this.loadedAt = Date.now();
        })
        .catch(() => {
          // Keep the last good value and go on without a fresh one (the doctor reports why); try again soon.
          if (attempt === this.attempt) this.loadedAt = Date.now() - this.ttlMs + this.retryMs;
        })
        .finally(() => {
          if (attempt === this.attempt) this.loading = undefined;
        });
    }
    return this.loading;
  }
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
  /**
   * The model for questions that need reasoning (sums, date math, free slots) when `qwenModel` has no thinking
   * (an instruct build). It is swapped in for that question and out again. Without it everything stays on `qwenModel`.
   */
  qwenThinkingModel?: string;
  /**
   * How long the thinking model stays in after its answer, so a follow-up reasoning question does not pay a second
   * swap. An ordinary question in that time swaps back at once. Default 90 s; 0 swaps back straight after the answer.
   */
  thinkingLingerMs?: number;
  qwenNumCtx: number;
  /** How long after my last voice question the next one still continues that conversation. Default 30 minutes. */
  voiceContinueMs?: number;
  /** Looks at free memory for a model that is about to load. Without it nothing is checked. */
  memoryCheck?: (model: string) => Promise<MemoryVerdict>;
  /** The people directory for the context packet. Without it nobody is looked up. */
  people?: PeopleSource;
  /** Words speech mishears ("cargo OS" for Kagu OS), fixed in what the model is sent. The system prompt already has them. */
  terms?: readonly Term[];
  now?: () => Date;
  /** Where the brain's own operational lines go (codes and numbers only, never message text). Default host's consoleLog. */
  log?: (line: string) => void;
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
  /** When this brain run began. Turns before it were refused, or not, by an earlier run this one cannot vouch for. */
  private readonly startedAt: Date;

  constructor(private readonly deps: BrainDeps) {
    this.now = deps.now ?? (() => new Date());
    this.startedAt = this.now();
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
   * The start-up preload (QWEN_PRELOAD): the same memory guard as a question, then the warm-up. A Mac that
   * cannot hold the model skips the load and the first question loads it instead.
   */
  async preload(): Promise<boolean> {
    if (this.deps.memoryCheck) {
      const loaded = await this.deps.ollama.loadedModels().catch((): string[] => []);
      if (!isLoaded(loaded, this.deps.qwenModel)) {
        const verdict = await this.deps.memoryCheck(this.deps.qwenModel).catch(() => undefined);
        if (!verdict?.ok) return false;
      }
    }
    return this.warmUp();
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

  /**
   * Returns the conversation id to use. Throws if it belongs to another user.
   * Voice questions with no id share one conversation: the one I last spoke in, if that was within
   * `voiceContinueMs`, otherwise a new one. "new", or saying "new conversation", always starts fresh.
   */
  openConversation(caller: Caller, conversationId: string | undefined, voice?: { mode: "continue" | "new" | undefined; message: string }): string {
    const { store } = this.deps;
    let id = conversationId;
    if (!id && voice?.mode) {
      const fresh = voice.mode === "new" || isNewConversationCommand(voice.message);
      if (fresh) store.clearVoiceSession(caller.userId);
      else {
        const session = store.voiceSession(caller.userId);
        const window = this.deps.voiceContinueMs ?? VOICE_CONTINUE_MS;
        if (session && this.now().getTime() - Date.parse(session.lastAt) <= window) id = session.conversationId;
      }
    }
    id ??= randomUUID();
    store.openConversation(id, caller.userId, this.now().toISOString());
    return id;
  }

  /** `options.interrupted`: the client opted in to `interrupted` (see api.ts); without it a cut-off turn is stored as before. */
  async runTurn(caller: Caller, conversationId: string, request: ChatRequest, emit: Emit, signal: AbortSignal, options: { interrupted?: boolean } = {}): Promise<void> {
    const { store, cloud } = this.deps;
    const started = Date.now();
    const createdAt = this.now().toISOString();
    const heard = route(request.message);
    // "cargo OS" from speech is Kagu OS (11 Dec). Only what the model gets; the stored request stays as written.
    const routed = { ...heard, text: fixHeardTerms(heard.text, this.deps.terms ?? []) };
    const turnId = randomUUID();
    // What was streamed so far, kept as the answer if the caller goes away mid-answer.
    // A tool call or draft between model rounds starts a new paragraph, so the rounds' text does not run together.
    let streamed = "";
    let newRound = false;
    let draftsMade = 0;
    const send = emit;
    emit = (event) => {
      if (event.type === "text.delta") {
        streamed = newRound && streamed.trim() ? `${streamed.trimEnd()}\n\n${event.text.trimStart()}` : streamed + event.text;
        newRound = false;
      } else if (event.type === "tool.call" || event.type === "draft.created") newRound = true;
      if (event.type === "draft.created") draftsMade += 1;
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
    const now = this.now();
    // The context packet goes on the user's turn, never in the system prompt: the system prompt and the
    // tool list must stay the same from one turn to the next, or Ollama re-reads all of it every time.
    const context = await this.turnContext(caller, routed.text, now, earlier.at(-1));
    // The guard runs inside the gateway on every tool call this turn, from either model.
    state.guard = context.guard;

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
    emit({ type: "turn.started", turnId, conversationId, model: routed.model, reason: routed.reason, continued: earlier.length > 0 });

    let outcome: { answer: string; stopReason: StopReason; costUsd?: number; claudeTurns?: number };
    let feedback: FeedbackCommand | undefined;
    // Only push-to-talk and live talk send `voice`; the wake phrase does not, so it can never approve.
    const spokenApproval = request.voice !== undefined && caller.role === "owner" && isApprovalCommand(routed.text);
    // An approval the recogniser was not sure of never reaches a model, on either route, and never approves (15 Dec).
    const unsureApproval = spokenApproval && isUnsureRecognition(request.recognition);
    try {
      outcome = unsureApproval
        ? await this.refuseUnsureApproval(caller, conversationId, turnId, routed.text, request.recognition, this.approvalTarget(earlier))
        : routed.model === "qwen"
          ? isOffloadCommand(routed.text)
            ? await this.offload()
            : request.voice && earlier.length === 0 && isNewConversationCommand(routed.text)
              ? { answer: "Okay, new conversation. What's up?", stopReason: "answered" as const }
              : spokenApproval
              ? await this.approveSpoken(caller, conversationId, this.approvalTarget(earlier), routed.text)
              : (feedback = parseFeedbackCommand(routed.text))
              ? this.saveFeedbackCommand(caller, turnId, earlier.at(-1), feedback)
              : // Thinking depends on what the caller wrote, not on the note added above.
            // The note comes after what Majed wrote. Put first, an English note made Qwen answer Turkish questions in English.
            await this.askQwen(ctx, systemPrompt, `${message}\n\n${context.note}`, history, this.qwenChoice(routed.text, request.think), emit)
          : // Each Claude run starts fresh, so its packet can sit in the system prompt.
            await this.askClaude(ctx, `${systemPrompt}\n\n${context.note}`, message, history, emit);
    } catch (error) {
      outcome = { answer: explain(error, signal), stopReason: "error" };
    }
    if (options.interrupted && signal.aborted && outcome.stopReason === "error") outcome = { ...outcome, ...interrupted(streamed) };
    // The model said something waits for approval, but no draft was made: say so, so the inbox is never
    // trusted to hold something that is not there (11 Dec). Streamed too, so voice speaks the correction.
    if (outcome.stopReason === "answered" && draftsMade === 0 && !spokenApproval && !news && claimsDraft(outcome.answer)) {
      outcome = { ...outcome, answer: `${outcome.answer.trimEnd()}\n\n${NO_DRAFT_CORRECTION}` };
      emit({ type: "text.delta", text: `\n\n${NO_DRAFT_CORRECTION}` });
    }

    // Voice questions keep the shared conversation's clock, so the next one within the window continues here.
    if (request.voice) store.setVoiceSession(caller.userId, conversationId, this.now().toISOString());
    const isPrivate = wasPrivate || state.privateRead;
    store.updateConversation(conversationId, { private: isPrivate, taintedBy: [...state.untrustedSources] });
    const durationMs = Date.now() - started;
    const finishedAt = this.now().toISOString();

    // Everything streamed, including text before a tool call: live voice may have spoken it. Local only.
    if (streamed) store.setStreamed(turnId, streamed);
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

  /**
   * The date, the time words worked out, the people named and Majed's accounts, plus the guard that
   * holds the turn to them. Only the owner gets the people directory and the accounts. Both come from a
   * cache refreshed in the background, so a slow Supabase or calendar helper never delays the answer;
   * only the very first turn waits, and at most a moment.
   */
  private async turnContext(caller: Caller, text: string, now: Date, previous?: { request: string; answer: string | null }) {
    const owner = caller.role === "owner";
    const [people, accountLines] = owner ? await Promise.all([this.peopleCache.get(), this.accountsCache.get()]) : [[], []];
    const lastWhatsNewAt = this.deps.store.recentRequests(caller.userId).find((r) => asksWhatsNew(r.request))?.createdAt;
    // Until the directory has loaded once, a draft that names someone waits for it rather than passing unchecked.
    const loadPeople = owner ? () => this.peopleCache.ready() : undefined;
    const tools = new Set(this.gateway.describeTools(caller).map((t) => t.name));
    return buildTurnContext({
      message: text,
      now,
      people,
      accountLines,
      lastWhatsNewAt,
      tools,
      ...(previous ? { previous: { request: previous.request, answer: previous.answer ?? "" } } : {}),
      ...(loadPeople ? { loadPeople } : {}),
    });
  }

  private readonly peopleCache = new BackgroundValue<Person[]>(async () => (await this.deps.people?.list()) ?? [], [], PEOPLE_CACHE_MS);

  /** "Calendars: ...", "Mail accounts: ..." from the packages that offer them. */
  private readonly accountsCache = new BackgroundValue<string[]>(
    async () => {
      const timeout = () => new Promise<string[]>((resolve) => setTimeout(() => resolve([]), ACCOUNTS_TIMEOUT_MS).unref());
      const results = await Promise.all(
        this.packages.map((pkg) => (pkg.contextLines ? Promise.race([pkg.contextLines().catch(() => []), timeout()]) : Promise.resolve([]))),
      );
      return results.flat().filter((l): l is string => typeof l === "string").map((l) => l.slice(0, 300)).slice(0, 10);
    },
    [],
    ACCOUNTS_CACHE_MS,
  );

  /**
   * "note this as an issue": saves the message as feedback on the answer before it, with no model involved.
   * The answer only says "saved" because the row has just been written; a failed write throws and the turn
   * reports the error instead.
   */
  private saveFeedbackCommand(caller: Caller, turnId: string, previous: StoredTurn | undefined, command: FeedbackCommand): { answer: string; stopReason: StopReason } {
    const { store, cloud } = this.deps;
    const target = previous ?? store.getTurn(turnId);
    if (!target) throw new Error("feedback: the turn to attach the note to is missing");
    const at = this.now().toISOString();
    store.addFeedback({ turnId: target.id, userId: caller.userId, rating: command.rating, note: command.note, at });
    cloud.write(
      feedbackRow({ turnId: target.id, conversationId: target.conversationId, actorId: caller.userId, model: target.model, private: target.private, at }, command.rating, command.note),
    );
    return { answer: feedbackSavedAnswer(command.rating, previous !== undefined), stopReason: "answered" };
  }

  /**
   * "approved" by push-to-talk or live talk: runs the one draft the previous answer made, through the same
   * gateway.approve as the inbox button, with that draft's hash. See voice-approval.ts for every condition.
   */
  private async approveSpoken(caller: Caller, conversationId: string, previous: StoredTurn | undefined, text: string): Promise<{ answer: string; stopReason: StopReason }> {
    const answered = (answer: string) => ({ answer, stopReason: "answered" as const });
    const waiting = await this.waitingDraft(caller, conversationId, previous, text);
    if (!("draft" in waiting)) return answered(waiting.answer);
    const { draft } = waiting;
    const what = redactSecrets(draft.preview.title);
    try {
      const done = await this.gateway.approve(draft.id, caller, draft.payloadHash);
      if (done.status === "executed") return answered(`Done: ${what}.`);
      return answered(`Approved, but it didn't go through: ${what}. You can see why in your approvals.`);
    } catch (error) {
      if (error instanceof ApprovalError) return answered(`I couldn't approve it: ${error.message}`);
      throw error;
    }
  }

  /**
   * Turns whose spoken approval was refused as unsure, so the next approval looks past them to the draft. Kept in
   * memory only: after a restart a retry finds nothing and says so, which never approves anything.
   */
  private readonly unsureRefusals = new Set<string>();

  /**
   * The one draft a spoken approval would run: made by this user, in this conversation, by `previous`, still pending
   * and inside the window. Otherwise the line that says why not. Approves nothing.
   */
  private async waitingDraft(caller: Caller, conversationId: string, previous: StoredTurn | undefined, text: string): Promise<{ draft: Draft } | { answer: string }> {
    if (!previous) return { answer: NOTHING_TO_APPROVE };
    const drafts = await this.gateway.listDrafts();
    const made = drafts.filter(
      (d) => d.createdBy.conversationId === conversationId && d.createdBy.turnId === previous.id && d.createdBy.userId === caller.userId,
    );
    if (made.length > 1) return { answer: `My last reply made ${made.length} drafts, so I can't tell which one you mean. Approve them in your approvals.` };
    const draft = made[0];
    if (!draft) {
      // The turn before reads like an unsure refusal from before this brain started: say why nothing ran, but only
      // while a draft of mine in this conversation is still pending. Its stored text is never trusted to approve.
      const restartedSince =
        Date.parse(previous.createdAt) < this.startedAt.getTime() &&
        isUnsureApprovalLine(previous.answer) &&
        isApprovalCommand(route(previous.request).text) &&
        drafts.some((d) => d.status === "pending" && d.createdBy.conversationId === conversationId && d.createdBy.userId === caller.userId);
      return { answer: restartedSince ? inApprovalLanguage(text, RESTARTED_SINCE_REFUSAL) : NOTHING_TO_APPROVE };
    }
    if (draft.status !== "pending") return { answer: NOTHING_TO_APPROVE };
    if (this.now().getTime() - Date.parse(draft.createdAt) > VOICE_APPROVAL_WINDOW_MS) {
      return { answer: "That draft is more than 5 minutes old, so I didn't send it. Approve it in your approvals, or ask me again." };
    }
    return { draft };
  }

  /**
   * The turn a spoken approval answers: the one right before, skipping only turns this run refused as unsure. Fails
   * closed: a stored answer that reads like a refusal is never skipped, since a model can write the same words.
   */
  private approvalTarget(earlier: readonly StoredTurn[]): StoredTurn | undefined {
    for (let i = earlier.length - 1; i >= 0; i -= 1) {
      const turn = earlier[i]!;
      if (!this.unsureRefusals.has(turn.id)) return turn;
    }
    return undefined;
  }

  /**
   * An approval said by voice that the recogniser was not sure of. It never approves and never reaches a model. When
   * a draft really is waiting, the fixed line says the approval was not heard and the draft still waits; otherwise
   * the answer is the same line a clear approval would get (nothing waiting, two drafts, too old), and the turn is
   * not a refusal. Logged with a code and the numbers only, never the words.
   */
  private async refuseUnsureApproval(
    caller: Caller,
    conversationId: string,
    turnId: string,
    text: string,
    recognition: Recognition | undefined,
    target: StoredTurn | undefined,
  ): Promise<{ answer: string; stopReason: StopReason }> {
    const waiting = await this.waitingDraft(caller, conversationId, target, text);
    if (!("draft" in waiting)) return { answer: waiting.answer, stopReason: "answered" };
    this.unsureRefusals.add(turnId);
    if (this.unsureRefusals.size > 1_000) this.unsureRefusals.delete(this.unsureRefusals.values().next().value!);
    (this.deps.log ?? ((line) => consoleLog.warn(line)))(
      `voice approval refused: code=unsure_recognition unsure=${recognition?.unsure} average=${recognition?.average} words=${recognition?.words} turn=${turnId}`,
    );
    return { answer: inApprovalLanguage(text, UNSURE_APPROVAL), stopReason: "answered" };
  }

  /** "offload now": takes Qwen (and the thinking model, if it is in) out of memory at once. The next question loads it again. */
  private async offload(): Promise<{ answer: string; stopReason: StopReason }> {
    const { ollama, qwenModel, qwenThinkingModel } = this.deps;
    const loaded = await ollama.loadedModels();
    const inMemory = [qwenModel, ...(qwenThinkingModel ? [qwenThinkingModel] : [])].filter((m) => isLoaded(loaded, m));
    if (inMemory.length === 0) {
      return { answer: `${qwenModel} is not in memory, so there is nothing to free.`, stopReason: "answered" };
    }
    for (const model of inMemory) await ollama.unload(model);
    return { answer: `Done. ${inMemory.join(" and ")} ${inMemory.length > 1 ? "are" : "is"} out of memory. The next question loads it again, which takes a few extra seconds.`, stopReason: "answered" };
  }

  /**
   * Which local model answers, and whether it thinks. An instruct model answers everything except questions that
   * need reasoning, which go to the thinking model when one is set. A caller's `think` forces either way.
   */
  private qwenChoice(text: string, override: boolean | undefined): QwenChoice {
    const { qwenModel, qwenThinkingModel } = this.deps;
    if (qwenThinkingModel && qwenThinkingModel !== qwenModel && hasNoThinking(qwenModel) && (override ?? needsReasoning(text))) {
      return { model: qwenThinkingModel, think: true };
    }
    return { model: qwenModel, think: shouldThink(text, override) };
  }

  private async askQwen(
    ctx: ToolContext,
    systemPrompt: string,
    message: string,
    history: Array<{ request: string; answer: string }>,
    choice: QwenChoice,
    emit: Emit,
  ): Promise<{ answer: string; stopReason: StopReason }> {
    const { ollama, qwenModel } = this.deps;
    const { model, think } = choice;
    // Waits while the other model is answering, then puts this one in charge. Two 18 GB models do not fit together,
    // and unloading a model in the middle of another question's answer would cut that answer off.
    await this.acquireModel(model);
    let refused = false;
    try {
      // Only a model that is not loaded yet needs the check; one already in memory costs nothing more.
      if (this.deps.memoryCheck) {
        const loaded = await ollama.loadedModels().catch((): string[] => []);
        if (!isLoaded(loaded, model)) {
          const verdict = await this.deps.memoryCheck(model);
          if (!verdict.ok) {
            refused = true;
            return { answer: verdict.message, stopReason: "error" };
          }
        }
      }
      const result = await runQwenTurn({
        ollama,
        gateway: this.gateway,
        model,
        numCtx: this.deps.qwenNumCtx,
        systemPrompt,
        history,
        message,
        think,
        ctx,
        onDelta: (text) => emit({ type: "text.delta", text }),
      });
      return { answer: result.answer, stopReason: result.stopReason };
    } finally {
      // A refused thinking model never loaded, so there is nothing to linger for: the fast model comes back now.
      this.releaseModel(model !== qwenModel, refused);
    }
  }

  /**
   * The background swap back to the fast model after a thinking turn. Tests wait on it. It starts once the thinking
   * model has lingered for `thinkingLingerMs` with no question, or at once when an ordinary question comes in.
   */
  swapBack: Promise<void> = Promise.resolve();

  /** The local model in charge: the one loaded, or about to be. Starts as the fast model. */
  private activeModel: string | undefined;
  /** Local turns answering on `activeModel` right now. */
  private modelTurns = 0;
  /** Turns waiting for the other model's turns to finish. */
  private modelWaiters: Array<() => void> = [];
  private lingerTimer: ReturnType<typeof setTimeout> | undefined;

  private async acquireModel(model: string): Promise<void> {
    const { ollama, qwenModel } = this.deps;
    this.activeModel ??= qwenModel;
    while (this.modelTurns > 0 && this.activeModel !== model) {
      await new Promise<void>((resolve) => this.modelWaiters.push(resolve));
    }
    if (this.lingerTimer) {
      clearTimeout(this.lingerTimer);
      this.lingerTimer = undefined;
    }
    // A swap back already on its way finishes first, so models never load over each other.
    await this.swapBack;
    if (this.activeModel !== model) {
      const leaving = this.activeModel;
      this.activeModel = model;
      const loaded = await ollama.loadedModels().catch((): string[] => []);
      if (isLoaded(loaded, leaving)) await ollama.unload(leaving).catch(() => undefined);
    }
    this.modelTurns += 1;
  }

  private releaseModel(thinkingTurn: boolean, swapBackNow = false): void {
    this.modelTurns -= 1;
    if (this.modelTurns > 0) return;
    const waiters = this.modelWaiters.splice(0);
    for (const wake of waiters) wake();
    // Someone is waiting: they take over (and swap if they need the other model). Otherwise the thinking model
    // lingers a little for a follow-up reasoning question, then the fast model is read back in.
    if (!thinkingTurn || waiters.length > 0) return;
    const linger = swapBackNow ? 0 : (this.deps.thinkingLingerMs ?? THINKING_LINGER_MS);
    if (linger <= 0) {
      this.startSwapBack();
      return;
    }
    this.lingerTimer = setTimeout(() => {
      this.lingerTimer = undefined;
      this.startSwapBack();
    }, linger);
    this.lingerTimer.unref?.();
  }

  private startSwapBack(): void {
    const { ollama, qwenModel } = this.deps;
    const thinking = this.activeModel;
    if (this.modelTurns > 0 || !thinking || thinking === qwenModel) return;
    this.activeModel = qwenModel;
    this.swapBack = this.swapBack
      .then(() => ollama.unload(thinking))
      .catch(() => undefined)
      .then(() => this.warmUp())
      .then(() => undefined);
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

  /** Live voice: shortens the caller's latest turn to what was actually heard. See spoken.ts for every rule. */
  recordSpoken(caller: Caller, turnId: string, spoken: string): SpokenResult {
    return recordSpoken(this.deps.store, caller, turnId, spoken, this.now());
  }

  /** My chats, newest first, with which one voice questions currently continue. */
  conversations(caller: Caller, options: { limit: number; query?: string | undefined }) {
    const { store } = this.deps;
    const session = store.voiceSession(caller.userId);
    const window = this.deps.voiceContinueMs ?? VOICE_CONTINUE_MS;
    const live = session && this.now().getTime() - Date.parse(session.lastAt) <= window ? session.conversationId : undefined;
    return store.listConversations(caller.userId, options).map((c) => ({ ...c, voice: c.id === live }));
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

/** How long the thinking model stays in after an answer before the fast model is read back in. */
const THINKING_LINGER_MS = 90_000;

interface QwenChoice {
  model: string;
  think: boolean;
}

function isLoaded(loaded: readonly string[], model: string): boolean {
  return loaded.some((m) => m === model || m === `${model}:latest`);
}
