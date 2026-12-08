/**
 * The gate. Every tool call from either model goes through `call`, and the
 * only way a draft tool's `execute` ever runs is `approve`.
 */
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import {
  DraftPreviewSchema,
  takesTimeWindow,
  ToolNameSchema,
  type Caller,
  type Draft,
  type DraftStatus,
  type DraftTool,
  type Privacy,
  type ToolCallResult,
  type ToolContext,
  type ToolDefinition,
  type ToolErrorCode,
  type ToolPackage,
} from "./contract.js";
import type { DraftStore } from "./draft-store.js";
import { mintGrant } from "./grant.js";
import { redactSecrets } from "./redact.js";
import { wrapUntrusted } from "./untrusted.js";

export const DEFAULT_DRAFT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_RESULT_CHARS = 16_000;

export type ApprovalErrorCode =
  | "forbidden"
  | "not_found"
  | "not_pending"
  | "expired"
  | "stale"
  | "invalid_payload";

export class ApprovalError extends Error {
  constructor(
    readonly code: ApprovalErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "ApprovalError";
  }
}

export type GatewayEvent =
  | {
      type: "tool_call";
      ctx: ToolContext;
      tool: string;
      input: unknown;
      result: ToolCallResult;
      /** `private` when the tool is private, or unknown. */
      privacy: Privacy;
      durationMs: number;
    }
  | {
      type:
        | "draft_created"
        | "draft_edited"
        | "draft_approved"
        | "draft_executed"
        | "draft_failed"
        | "draft_cancelled"
        | "draft_expired";
      draft: Draft;
      by?: Caller;
    };

export interface TurnState {
  /** Tool calls made so far in this turn. */
  calls: number;
  /** Packages whose untrusted output was read in this turn. */
  untrustedSources: Set<string>;
  /** True once a `private` tool was called in this turn. */
  privateRead: boolean;
  /** Set by the brain for one turn. Applies to every model's calls, Qwen and Claude alike. */
  guard?: TurnGuard;
}

/** What a turn guard is told about the tool being called. */
export interface GuardedTool {
  name: string;
  kind: "read" | "draft";
  /** The package the tool belongs to. */
  source: string;
  /** `private` for tools that read or write private messages (mail, WhatsApp, Teams). */
  privacy: Privacy;
  /** The input takes `since` and `until`. */
  timeWindow: boolean;
  /** A draft tool that changes, deletes or replies to something that already exists. */
  changesExisting: boolean;
}

/**
 * The brain's per-turn checks, run inside the gate so no model can go around
 * them. Every method is optional, and a guard that throws is treated as a refusal.
 */
export interface TurnGuard {
  /** May rewrite the model's arguments before they are checked, e.g. to fill in `since` and `until`. */
  input?(tool: GuardedTool, input: unknown): unknown;
  /** A reason to refuse this draft, said to the model. Undefined lets it through. `input` is already checked. */
  refuseDraft?(tool: GuardedTool, input: unknown): string | undefined | Promise<string | undefined>;
  /** Told what every call was asked and returned. */
  observe?(tool: GuardedTool, result: ToolCallResult, input: unknown): void;
}

export interface ToolDescription {
  name: string;
  description: string;
  kind: "read" | "draft";
  /** JSON Schema for the input. */
  inputSchema: Record<string, unknown>;
}

export interface GatewayOptions {
  packages: readonly ToolPackage[];
  store: DraftStore;
  now?: () => Date;
  draftTtlMs?: number;
  onEvent?: (event: GatewayEvent) => void;
}

interface Registered {
  tool: ToolDefinition;
  source: string;
  inputSchema: Record<string, unknown>;
  guarded: GuardedTool;
}

export class ToolGateway {
  private readonly tools = new Map<string, Registered>();
  private readonly turns = new Map<string, TurnState>();
  private readonly packages: readonly ToolPackage[];
  private readonly store: DraftStore;
  private readonly now: () => Date;
  private readonly draftTtlMs: number;
  private readonly onEvent: ((event: GatewayEvent) => void) | undefined;

  constructor(options: GatewayOptions) {
    this.store = options.store;
    this.now = options.now ?? (() => new Date());
    this.draftTtlMs = options.draftTtlMs ?? DEFAULT_DRAFT_TTL_MS;
    this.onEvent = options.onEvent;
    this.packages = options.packages;
    for (const pkg of options.packages) {
      for (const tool of pkg.tools) {
        const problems = checkToolDefinition(tool);
        if (problems.length > 0) {
          throw new Error(`tool "${String(tool.name)}" in package "${pkg.name}" breaks the contract: ${problems.join("; ")}`);
        }
        if (this.tools.has(tool.name)) {
          throw new Error(`tool name "${tool.name}" is registered twice`);
        }
        this.tools.set(tool.name, {
          tool,
          source: pkg.name,
          inputSchema: z.toJSONSchema(tool.input) as Record<string, unknown>,
          guarded: {
            name: tool.name,
            kind: tool.kind,
            source: pkg.name,
            privacy: tool.privacy,
            timeWindow: takesTimeWindow(tool),
            changesExisting: tool.kind === "draft" && tool.changesExisting === true,
          },
        });
      }
    }
  }

  // ── What the models can do ────────────────────────────────────────────────

  /** The tools this caller may use. Approval is never among them. */
  describeTools(caller: Caller): ToolDescription[] {
    return [...this.tools.values()]
      .filter(({ tool }) => mayUse(caller, tool))
      .map(({ tool, inputSchema }) => ({
        name: tool.name,
        kind: tool.kind,
        description:
          tool.kind === "draft"
            ? `${tool.description} This only creates a draft. Nothing happens until Majed approves it.`
            : tool.description,
        inputSchema,
      }));
  }

  async call(name: string, rawInput: unknown, ctx: ToolContext): Promise<ToolCallResult> {
    const started = Date.now();
    const turn = this.turnState(ctx.turnId);
    turn.calls += 1;
    const registered = this.tools.get(name);
    let input = rawInput;
    let result: ToolCallResult;
    try {
      if (registered && turn.guard?.input) input = turn.guard.input(registered.guarded, rawInput);
      result = await this.dispatch(name, registered, input, ctx, turn);
    } catch {
      result = { ok: false, tool: name, error: { code: "needs_clarification", message: "The brain could not check this call. Ask Majed what he means." } };
    }
    if (registered) {
      try {
        turn.guard?.observe?.(registered.guarded, result, input);
      } catch {
        // A broken guard must not change what the model was told.
      }
    }
    this.emit({
      type: "tool_call",
      ctx,
      tool: name,
      input,
      result,
      privacy: registered ? this.effectivePrivacy(registered.tool, turn) : "private",
      durationMs: Date.now() - started,
    });
    return result;
  }

  private async dispatch(
    name: string,
    registered: Registered | undefined,
    rawInput: unknown,
    ctx: ToolContext,
    turn: TurnState,
  ): Promise<ToolCallResult> {
    const fail = (code: ToolErrorCode, message: string): ToolCallResult => ({
      ok: false,
      tool: name,
      error: { code, message: message.slice(0, 500) },
    });

    if (!registered) return fail("unknown_tool", `There is no tool called "${name}".`);
    const { tool, source } = registered;
    if (!mayUse(ctx.caller, tool)) return fail("forbidden", `"${name}" is only available to Majed.`);

    const input = tool.input.safeParse(rawInput ?? {});
    if (!input.success) return fail("invalid_input", z.prettifyError(input.error));

    if (tool.kind === "draft" && turn.guard?.refuseDraft) {
      const reason = await turn.guard.refuseDraft(registered.guarded, input.data);
      if (reason !== undefined) return fail("needs_clarification", reason);
    }

    if (tool.kind === "read" && tool.egress && turn.privateRead) {
      return fail(
        "egress_blocked",
        `"${name}" sends text out of this Mac, and this conversation has read private messages, so it is turned off here. ` +
          "Tell Majed to ask again in a new conversation.",
      );
    }

    if (tool.privacy === "private") turn.privateRead = true;

    try {
      if (tool.kind === "read") {
        const output = tool.output.safeParse(await tool.run(input.data, ctx));
        if (!output.success) {
          return fail("invalid_output", `"${name}" returned data that does not match its schema.`);
        }
        if (tool.untrusted) turn.untrustedSources.add(source);
        return {
          ok: true,
          kind: "read",
          tool: name,
          output: output.data,
          privacy: tool.privacy,
          untrusted: tool.untrusted,
        };
      }

      // Draft tools stop here. `execute` is not reachable from this method.
      const payload = tool.payload.safeParse(await tool.prepare(input.data, ctx));
      if (!payload.success) {
        return fail("invalid_output", `"${name}" prepared a payload that does not match its schema.`);
      }
      const draft = await this.createDraft(tool, payload.data, ctx, turn);
      return { ok: true, kind: "draft", tool: name, draft };
    } catch (error) {
      return fail("tool_failed", error instanceof Error ? error.message : String(error));
    }
  }

  /** The text a model sees for a result: secrets stripped, outside text wrapped. */
  render(result: ToolCallResult): string {
    if (!result.ok) return `Tool error (${result.error.code}): ${redactSecrets(result.error.message)}`;
    if (result.kind === "draft") {
      return redactSecrets(
        `Draft ${result.draft.id} is waiting for Majed's approval: "${result.draft.preview.title}". ` +
          "Nothing has been sent or changed. Say that it is in the approvals inbox; do not say it is done.",
      );
    }
    let text = redactSecrets(JSON.stringify(result.output));
    if (text.length > MAX_RESULT_CHARS) {
      text = `${text.slice(0, MAX_RESULT_CHARS)}\n[cut: result was longer than ${MAX_RESULT_CHARS} characters]`;
    }
    if (!result.untrusted) return text;
    return wrapUntrusted(text, this.tools.get(result.tool)?.source ?? result.tool);
  }

  // ── Per-turn bookkeeping ──────────────────────────────────────────────────

  turnState(turnId: string): TurnState {
    let state = this.turns.get(turnId);
    if (!state) {
      state = { calls: 0, untrustedSources: new Set(), privateRead: false };
      this.turns.set(turnId, state);
    }
    return state;
  }

  endTurn(turnId: string): void {
    this.turns.delete(turnId);
  }

  // ── What only Majed can do ────────────────────────────────────────────────

  async getDraft(id: string): Promise<Draft | undefined> {
    const draft = await this.store.get(id);
    return draft ? this.expireIfDue(draft) : undefined;
  }

  async listDrafts(filter?: { status?: DraftStatus }): Promise<Draft[]> {
    const status = filter?.status;
    // Expired drafts are still stored as pending until someone looks, so "expired" also reads pending ones.
    const drafts = !status
      ? await this.store.list()
      : status === "expired"
        ? [...(await this.store.list({ status: "expired" })), ...(await this.store.list({ status: "pending" }))]
        : await this.store.list({ status });
    const current = await Promise.all(drafts.map((d) => this.expireIfDue(d)));
    return current.filter((d) => !status || d.status === status);
  }

  /** Runs an approved draft. `payloadHash` must be the hash Majed was shown. */
  async approve(id: string, by: Caller, payloadHash: string): Promise<Draft> {
    const { draft, tool } = await this.pendingDraft(id, by);
    // Both checks: the hash Majed saw is the stored one, and the stored payload still has that hash.
    if (draft.payloadHash !== payloadHash || hashPayload(draft.payload) !== payloadHash) {
      throw new ApprovalError("stale", "This draft changed after it was shown. Review it again.");
    }
    const payload = tool.payload.safeParse(draft.payload);
    if (!payload.success) {
      throw new ApprovalError("invalid_payload", "The stored payload no longer matches the tool's schema.");
    }

    const approvedAt = this.now().toISOString();
    const approved = await this.store.transition(
      id,
      { status: "pending", payloadHash },
      { status: "approved", decidedAt: approvedAt, decidedBy: by.userId },
    );
    // Lost a race with another approve, an edit or a cancel: do not run.
    if (!approved) throw new ApprovalError("not_pending", "This draft is no longer waiting for approval.");
    this.emit({ type: "draft_approved", draft: approved, by });

    let patch: Partial<Draft>;
    try {
      const raw = await tool.execute(payload.data, {
        caller: by,
        approval: mintGrant({ draftId: id, approvedBy: by.userId, approvedAt, payloadHash }),
        signal: AbortSignal.timeout(120_000),
      });
      const result = tool.result.safeParse(raw);
      patch = result.success
        ? { status: "executed", result: result.data }
        : { status: "failed", error: "The action ran but returned a result that does not match its schema." };
    } catch (error) {
      patch = { status: "failed", error: (error instanceof Error ? error.message : String(error)).slice(0, 500) };
    }
    const done = (await this.store.transition(id, { status: "approved" }, patch)) ?? { ...approved, ...patch };
    this.emit({ type: done.status === "executed" ? "draft_executed" : "draft_failed", draft: done, by });
    return done;
  }

  /** Majed rewrites the payload. The draft stays pending and gets a new hash. */
  async edit(id: string, by: Caller, newPayload: unknown): Promise<Draft> {
    const { draft, tool } = await this.pendingDraft(id, by);
    const payload = tool.payload.safeParse(newPayload);
    if (!payload.success) throw new ApprovalError("invalid_payload", z.prettifyError(payload.error));
    let preview: z.infer<typeof DraftPreviewSchema>;
    try {
      const parsed = DraftPreviewSchema.safeParse(tool.preview(payload.data));
      if (!parsed.success) {
        throw new ApprovalError("invalid_payload", `The edited draft cannot be shown: ${z.prettifyError(parsed.error)}`);
      }
      preview = parsed.data;
    } catch (error) {
      if (error instanceof ApprovalError) throw error;
      throw new ApprovalError("invalid_payload", "The edited draft cannot be shown. Change it and try again.");
    }
    const edited = await this.store.transition(
      id,
      { status: "pending", payloadHash: draft.payloadHash },
      {
        payload: payload.data,
        payloadHash: hashPayload(payload.data),
        preview,
        originalPayload: draft.originalPayload ?? draft.payload,
      },
    );
    if (!edited) throw new ApprovalError("not_pending", "This draft is no longer waiting for approval.");
    this.emit({ type: "draft_edited", draft: edited, by });
    return edited;
  }

  async cancel(id: string, by: Caller, reason?: string): Promise<Draft> {
    await this.pendingDraft(id, by);
    const cancelled = await this.store.transition(
      id,
      { status: "pending" },
      {
        status: "cancelled",
        decidedAt: this.now().toISOString(),
        decidedBy: by.userId,
        ...(reason ? { cancelReason: reason.slice(0, 500) } : {}),
      },
    );
    if (!cancelled) throw new ApprovalError("not_pending", "This draft is no longer waiting for approval.");
    this.emit({ type: "draft_cancelled", draft: cancelled, by });
    return cancelled;
  }

  /**
   * Called once when the brain starts. Each package may name drafts of its own tools that a crash left
   * half-run; those still approved become failed with the package's message, and are reported like any
   * failed draft. Nothing is executed. A package can only name drafts of its own tools.
   */
  async recoverInterrupted(): Promise<Draft[]> {
    const recovered: Draft[] = [];
    for (const pkg of this.packages) {
      if (typeof pkg.interruptedDrafts !== "function") continue;
      let reported: Array<{ draftId: string; error: string }>;
      try {
        reported = await pkg.interruptedDrafts();
      } catch {
        continue;
      }
      for (const item of Array.isArray(reported) ? reported : []) {
        if (typeof item?.draftId !== "string" || typeof item.error !== "string") continue;
        const draft = await this.store.get(item.draftId);
        // Its own tools only. A tool turned off since (not registered now) is known by its package prefix.
        const owner = this.tools.get(draft?.tool ?? "")?.source ?? (draft?.tool.startsWith(`${pkg.name}_`) ? pkg.name : undefined);
        if (!draft || owner !== pkg.name) continue;
        const failed = await this.store.transition(draft.id, { status: "approved" }, { status: "failed", error: item.error.slice(0, 500) });
        if (!failed) continue;
        this.emit({ type: "draft_failed", draft: failed });
        recovered.push(failed);
      }
    }
    return recovered;
  }

  // ── Internals ─────────────────────────────────────────────────────────────

  private async pendingDraft(id: string, by: Caller): Promise<{ draft: Draft; tool: DraftTool }> {
    if (by.role !== "owner") throw new ApprovalError("forbidden", "Only Majed can decide on drafts.");
    const stored = await this.store.get(id);
    if (!stored) throw new ApprovalError("not_found", "There is no draft with that id.");
    const draft = await this.expireIfDue(stored);
    if (draft.status === "expired") throw new ApprovalError("expired", "This draft expired. Ask for it again.");
    if (draft.status !== "pending") {
      throw new ApprovalError("not_pending", `This draft is already ${draft.status}.`);
    }
    const tool = this.tools.get(draft.tool)?.tool;
    if (!tool || tool.kind !== "draft") {
      throw new ApprovalError("not_found", `The tool "${draft.tool}" is no longer installed.`);
    }
    return { draft, tool };
  }

  private async expireIfDue(draft: Draft): Promise<Draft> {
    if (draft.status !== "pending" || this.now().toISOString() < draft.expiresAt) return draft;
    const expired = await this.store.transition(draft.id, { status: "pending" }, { status: "expired" });
    if (!expired) return (await this.store.get(draft.id)) ?? draft;
    this.emit({ type: "draft_expired", draft: expired });
    return expired;
  }

  private async createDraft(tool: DraftTool, payload: unknown, ctx: ToolContext, turn: TurnState): Promise<Draft> {
    const createdAt = this.now();
    const draft: Draft = {
      id: randomUUID(),
      tool: tool.name,
      status: "pending",
      preview: DraftPreviewSchema.parse(tool.preview(payload)),
      payload,
      payloadHash: hashPayload(payload),
      privacy: this.effectivePrivacy(tool, turn),
      taintedBy: [...turn.untrustedSources].sort(),
      createdBy: {
        userId: ctx.caller.userId,
        model: ctx.model,
        conversationId: ctx.conversationId,
        turnId: ctx.turnId,
      },
      createdAt: createdAt.toISOString(),
      expiresAt: new Date(createdAt.getTime() + this.draftTtlMs).toISOString(),
    };
    await this.store.insert(draft);
    this.emit({ type: "draft_created", draft, by: ctx.caller });
    return draft;
  }

  /** A draft written after private text was read may quote it, so it is private too. */
  private effectivePrivacy(tool: ToolDefinition, turn: TurnState): Privacy {
    return tool.privacy === "private" || turn.privateRead ? "private" : "standard";
  }

  private emit(event: GatewayEvent): void {
    try {
      this.onEvent?.(event);
    } catch {
      // A broken logger must never change what a tool call or an approval does.
    }
  }
}

function mayUse(caller: Caller, tool: ToolDefinition): boolean {
  return caller.role === "owner" || tool.audience === "admin";
}

/** Every way a tool definition can break the contract. Empty means it is fine. */
export function checkToolDefinition(tool: ToolDefinition): string[] {
  const t = tool as unknown as Record<string, unknown>;
  const problems: string[] = [];
  const isFn = (key: string): boolean => typeof t[key] === "function";

  if (!ToolNameSchema.safeParse(t["name"]).success) {
    problems.push("name must be snake_case with a package prefix, e.g. gmail_search");
  }
  if (typeof t["description"] !== "string" || t["description"].trim().length < 10) {
    problems.push("description is missing or too short");
  }
  if (t["audience"] !== "owner" && t["audience"] !== "admin") problems.push('audience must be "owner" or "admin"');
  if (t["privacy"] !== "private" && t["privacy"] !== "standard") {
    problems.push('privacy must be "private" or "standard"');
  }
  if (t["privacy"] === "private" && t["audience"] !== "owner") {
    problems.push("private tools must have audience owner");
  }
  if (!(t["input"] instanceof z.ZodObject)) {
    problems.push("input must be a z.object");
  } else {
    try {
      z.toJSONSchema(t["input"]);
    } catch {
      problems.push("input cannot be turned into JSON Schema");
    }
  }

  if (t["kind"] === "read") {
    if (typeof t["untrusted"] !== "boolean") problems.push("read tools must set untrusted to true or false");
    if (typeof t["egress"] !== "boolean") problems.push("read tools must set egress to true or false");
    if (!(t["output"] instanceof z.ZodType)) problems.push("output must be a zod schema");
    if (!isFn("run")) problems.push("run is missing");
    if (isFn("execute")) problems.push("read tools cannot have execute; make it a draft tool");
  } else if (t["kind"] === "draft") {
    if (!(t["payload"] instanceof z.ZodType)) problems.push("payload must be a zod schema");
    if (!(t["result"] instanceof z.ZodType)) problems.push("result must be a zod schema");
    for (const fn of ["prepare", "preview", "execute"]) if (!isFn(fn)) problems.push(`${fn} is missing`);
    if (t["changesExisting"] !== undefined && typeof t["changesExisting"] !== "boolean") {
      problems.push("changesExisting must be true or false when set");
    }
  } else {
    problems.push('kind must be "read" or "draft"');
  }
  return problems;
}

export function hashPayload(payload: unknown): string {
  return createHash("sha256").update(canonicalJson(payload)).digest("hex");
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}
