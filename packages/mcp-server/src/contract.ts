/**
 * The tool contract. Every lane builds on this file.
 * Locked at version 1 on 2026-12-05. Changing it needs Majed's OK (see CLAUDE.md).
 * Round 2 (2026-12-07, approved in docs/PLAN.md items 5 and 6): the time window
 * on read tools, `changesExisting` on draft tools, preview warnings and the
 * `needs_clarification` error. All additive; nothing existing changed meaning.
 * Round 2 (2026-12-07, approved in item 4): `isApprovalGrant`, so an `execute`
 * that acts on the world can refuse a grant the gateway did not mint. Additive.
 * Round 2 follow-up (2026-12-08, approved by Majed): `ToolPackage.interruptedDrafts`,
 * the start-up hook for drafts a crash left half-run. Optional and additive.
 *
 * Two kinds of tool, and only two:
 *   - read tools run freely and return data
 *   - draft tools never act: they prepare a payload, which the gateway stores
 *     as a pending draft. Only an approved draft runs, and only the gateway
 *     can run it.
 *
 * Approval is not a tool. No model can see or call it; it is reached only
 * through the brain's HTTP API by the signed-in owner.
 */
import { z } from "zod";
import type { ApprovalGrant } from "./grant.js";

export const CONTRACT_VERSION = 1;

// ── Who is asking ───────────────────────────────────────────────────────────

/** `owner` is Majed. `admin` is any other Kagu OS admin. */
export const RoleSchema = z.enum(["owner", "admin"]);
export type Role = z.infer<typeof RoleSchema>;

export const CallerSchema = z.object({
  userId: z.string().min(1),
  role: RoleSchema,
});
export type Caller = z.infer<typeof CallerSchema>;

export const ModelSchema = z.enum(["qwen", "claude"]);
export type Model = z.infer<typeof ModelSchema>;

// ── Tool metadata ───────────────────────────────────────────────────────────

/**
 * Who may use a tool.
 *   - `owner`: private sources (mail, WhatsApp, Teams, personal calendar)
 *   - `admin`: Kagu work any admin may see
 */
export const AudienceSchema = z.enum(["owner", "admin"]);
export type Audience = z.infer<typeof AudienceSchema>;

/**
 * `private` marks tools whose data holds private message text (mail,
 * WhatsApp, Teams). Their inputs, outputs and any turn that used them stay
 * in the local SQLite file and never reach Supabase or cloud logs.
 */
export const PrivacySchema = z.enum(["private", "standard"]);
export type Privacy = z.infer<typeof PrivacySchema>;

export const TOOL_NAME_PATTERN = /^[a-z][a-z0-9]*(_[a-z0-9]+)+$/;
export const ToolNameSchema = z
  .string()
  .max(64)
  .regex(TOOL_NAME_PATTERN, "tool names are snake_case with a package prefix, e.g. gmail_search");

/** Passed to every tool call. */
export interface ToolContext {
  readonly caller: Caller;
  readonly conversationId: string;
  readonly turnId: string;
  /** Which model asked for this call. */
  readonly model: Model;
  readonly signal: AbortSignal;
}

/** Passed to `execute`. Only the gateway can mint the grant inside it. */
export interface ExecuteContext {
  readonly caller: Caller;
  readonly approval: ApprovalGrant;
  readonly signal: AbortSignal;
}

type ObjectSchema = z.ZodObject<z.ZodRawShape>;

interface ToolBase<I extends ObjectSchema> {
  readonly name: string;
  /** Shown to the models. Say what it returns and when to use it. */
  readonly description: string;
  readonly audience: Audience;
  readonly privacy: Privacy;
  readonly input: I;
}

// ── Time windows ────────────────────────────────────────────────────────────

/**
 * Every read tool that reads messages, mail or events takes these two fields,
 * spread into its input: `input: z.object({ ...TimeWindowShape, ... })`.
 * `since` is inclusive, `until` exclusive. The brain works out time words such
 * as "today" itself and fills these in, so the model never does date maths.
 */
export const TimeWindowShape = {
  since: z.iso
    .datetime({ offset: true })
    .optional()
    .describe("Only items at or after this instant (ISO 8601). Copy it from the clock note; never work it out yourself"),
  until: z.iso
    .datetime({ offset: true })
    .optional()
    .describe("Only items before this instant (ISO 8601). Copy it from the clock note"),
};

/**
 * Every windowed input adds this check: `z.object({...}).refine(sinceBeforeUntil, WINDOW_ORDER)`,
 * so a reversed window is refused with invalid_input. It would return nothing, and "nothing" then
 * reads as "no such thing".
 */
export function sinceBeforeUntil(input: { since?: string | undefined; until?: string | undefined }): boolean {
  return input.since === undefined || input.until === undefined || Date.parse(input.since) < Date.parse(input.until);
}
export const WINDOW_ORDER = { message: "`since` must be before `until`", path: ["until"] };

/** True when a tool's input takes the time window, so the brain may fill it in. */
export function takesTimeWindow(tool: Pick<ToolDefinition, "input">): boolean {
  const shape = tool.input.shape;
  return "since" in shape && "until" in shape;
}

// ── Read tools ──────────────────────────────────────────────────────────────

export interface ReadTool<I extends ObjectSchema = ObjectSchema, O extends z.ZodType = z.ZodType>
  extends ToolBase<I> {
  readonly kind: "read";
  /**
   * True when the output carries text written by anyone other than Majed or
   * this codebase: email, WhatsApp, Teams, Kagu OS messages, GitHub issues,
   * web pages. The gateway wraps and labels such output before a model sees it.
   * There is no default: every read tool has to decide.
   */
  readonly untrusted: boolean;
  /**
   * True when the tool sends text the model chose to somewhere outside
   * Majed's own accounts: any URL, a search engine, a third-party API.
   * web_search and web_fetch are egress; Gmail, Calendar, Kagu OS and GitHub
   * are not. The gateway refuses egress tools in a conversation that has read
   * private messages, so a model tricked by an email cannot put that email
   * into a URL or a search query. There is no default.
   */
  readonly egress: boolean;
  readonly output: O;
  /** Must not change anything outside this process. */
  run(input: z.infer<I>, ctx: ToolContext): Promise<z.infer<O>>;
}

// ── Draft tools ─────────────────────────────────────────────────────────────

/** What the approval card shows. Plain text only. */
export const DraftPreviewSchema = z.object({
  /** One line: "Reply to Parsa: Re: invoice". */
  title: z.string().min(1).max(200),
  /** The full text of what will happen or be sent. */
  body: z.string().max(20_000),
  fields: z
    .array(z.object({ label: z.string().min(1).max(60), value: z.string().max(2_000) }))
    .max(20)
    .optional(),
  /**
   * Things Majed must notice before approving, shown in red at the top of the
   * card: "This event is in the past (2025)". Plain text, one line each.
   */
  warnings: z.array(z.string().min(1).max(300)).max(20).optional(),
});
export type DraftPreview = z.infer<typeof DraftPreviewSchema>;

export interface DraftTool<
  I extends ObjectSchema = ObjectSchema,
  P extends z.ZodType = z.ZodType,
  R extends z.ZodType = z.ZodType,
> extends ToolBase<I> {
  readonly kind: "draft";
  /**
   * True when the draft changes, deletes or replies to something a read tool
   * found (an event, a thread, a chat), rather than making something new.
   * The brain refuses such a draft while the last read from the same package
   * came back empty or with several candidates: the model has to ask first.
   */
  readonly changesExisting?: boolean;
  /** Exactly what will run if approved. Stored, shown, editable, hashed. */
  readonly payload: P;
  readonly result: R;
  /** Turn the model's input into a payload. Must not act on the outside world. */
  prepare(input: z.infer<I>, ctx: ToolContext): Promise<z.infer<P>>;
  /** Pure. Called again after Majed edits the payload. */
  preview(payload: z.infer<P>): DraftPreview;
  /** Runs the approved payload. Only ever called by the gateway. */
  execute(payload: z.infer<P>, ctx: ExecuteContext): Promise<z.infer<R>>;
}

export type ToolDefinition = ReadTool | DraftTool;

/** Helpers that keep the input and output types inferred from the schemas. */
export function defineReadTool<I extends ObjectSchema, O extends z.ZodType>(
  tool: Omit<ReadTool<I, O>, "kind">,
): ReadTool<I, O> {
  return { ...tool, kind: "read" };
}

export function defineDraftTool<I extends ObjectSchema, P extends z.ZodType, R extends z.ZodType>(
  tool: Omit<DraftTool<I, P, R>, "kind">,
): DraftTool<I, P, R> {
  return { ...tool, kind: "draft" };
}

// ── Drafts ──────────────────────────────────────────────────────────────────

/**
 *   pending ──approve──▶ approved ──▶ executed
 *      │                     └──────▶ failed
 *      ├──cancel──▶ cancelled
 *      └──(time)──▶ expired
 * Every state but `pending` is final. A failed draft is never retried: the
 * model has to draft again and Majed has to approve again.
 */
export const DraftStatusSchema = z.enum([
  "pending",
  "approved",
  "executed",
  "failed",
  "cancelled",
  "expired",
]);
export type DraftStatus = z.infer<typeof DraftStatusSchema>;

export const DraftSchema = z.object({
  id: z.uuid(),
  tool: ToolNameSchema,
  status: DraftStatusSchema,
  preview: DraftPreviewSchema,
  payload: z.unknown(),
  /** sha256 of the payload. Approval must quote it, so what runs is what was shown. */
  payloadHash: z.string().regex(/^[0-9a-f]{64}$/),
  /** Set once Majed edits the payload; keeps what the model first wrote. */
  originalPayload: z.unknown().optional(),
  privacy: PrivacySchema,
  /** Untrusted sources read earlier in the same turn, shown on the approval card. */
  taintedBy: z.array(z.string()),
  createdBy: z.object({
    userId: z.string(),
    model: ModelSchema,
    conversationId: z.string(),
    turnId: z.string(),
  }),
  createdAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
  decidedAt: z.iso.datetime().optional(),
  decidedBy: z.string().optional(),
  cancelReason: z.string().max(500).optional(),
  result: z.unknown().optional(),
  error: z.string().optional(),
});
export type Draft = z.infer<typeof DraftSchema>;

// ── What a tool call returns ────────────────────────────────────────────────

export const ToolErrorCodeSchema = z.enum([
  "unknown_tool",
  "forbidden",
  "invalid_input",
  "invalid_output",
  "tool_failed",
  "step_cap",
  /** An egress tool, refused because the conversation has read private messages. */
  "egress_blocked",
  /** A draft refused by the brain because the request is unclear: the model must ask Majed first. */
  "needs_clarification",
]);
export type ToolErrorCode = z.infer<typeof ToolErrorCodeSchema>;

export type ToolCallResult =
  | {
      ok: true;
      kind: "read";
      tool: string;
      output: unknown;
      privacy: Privacy;
      untrusted: boolean;
    }
  | { ok: true; kind: "draft"; tool: string; draft: Draft }
  | { ok: false; tool: string; error: { code: ToolErrorCode; message: string } };

// ── Tool packages ───────────────────────────────────────────────────────────

export const DoctorResultSchema = z.object({
  status: z.enum(["ok", "fail", "skip"]),
  /** One line. Never private text or secrets. */
  detail: z.string().max(300),
  /** What Majed should do about a failure, e.g. "run: ollama pull qwen3:8b". */
  fix: z.string().max(300).optional(),
});
export type DoctorResult = z.infer<typeof DoctorResultSchema>;

/** One line of `pnpm run doctor`. */
export interface DoctorCheck {
  readonly name: string;
  run(): Promise<DoctorResult>;
}

export interface Logger {
  debug(message: string, meta?: Record<string, unknown>): void;
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

/** What the brain hands to each tool package at start-up. */
export interface HostServices {
  /** Read an environment variable by name. */
  env(name: string): string | undefined;
  /** macOS Keychain. Tokens and passwords live here, never in files or prompts. */
  readonly secrets: {
    get(name: string): Promise<string | undefined>;
    set(name: string, value: string): Promise<void>;
    delete(name: string): Promise<void>;
  };
  /** A directory on this Mac for local-only files such as SQLite databases. */
  readonly dataDir: string;
  readonly fetch: typeof fetch;
  /** Local log only. Still: never log private message text or secrets. */
  readonly log: Logger;
  /**
   * Majed's own Kagu OS Supabase session, never the service role key.
   * One shared session, because Supabase refresh tokens are single-use.
   */
  readonly kaguos: {
    accessToken(): Promise<string>;
  };
  now(): Date;
}

/**
 * An HTTP endpoint a package adds to the brain, for things that are not tools
 * (voice sends audio in and gets audio back). It uses web-standard types, so
 * the contract does not depend on the brain's web framework. The brain mounts
 * it behind its own sign-in check: `handle` only ever runs for a caller the
 * brain has already authenticated.
 */
export interface PackageRoute {
  readonly method: "GET" | "POST";
  /** The full path. It must sit under `/v1/<package name>/`; the brain refuses to start otherwise. */
  readonly path: string;
  handle(request: Request, caller: Caller): Promise<Response>;
}

export interface ToolPackage {
  /** Short package name, e.g. "gmail". Used as the untrusted-source label. */
  readonly name: string;
  readonly tools: readonly ToolDefinition[];
  readonly doctor?: readonly DoctorCheck[];
  /** Optional HTTP endpoints. Most packages have none. */
  readonly routes?: readonly PackageRoute[];
  /**
   * Optional lines for the context packet the brain gives the model each turn,
   * naming Majed's accounts: "Calendars: Home (default), BAU". Names only,
   * never message text. The brain caches them and skips a package that is slow.
   */
  contextLines?(): Promise<string[]>;
  /**
   * Optional. Called once when the brain starts: drafts of this package's tools that the brain stopped in
   * the middle of running (it crashed or was killed after approval). The gateway marks each one, if still
   * approved, as failed with `error`; nothing is ever run again. The package records that it reported them,
   * so a later start reports nothing. Ids and fixed messages only, never message text.
   */
  interruptedDrafts?(): Promise<Array<{ draftId: string; error: string }>>;
}

/**
 * What is wrong with a package's routes, or an empty list. A route may only
 * live under `/v1/<package name>/`, in plain lowercase segments, so a package
 * can never take over another package's path or one of the brain's own.
 */
export function packageRouteProblems(pkg: Pick<ToolPackage, "name" | "routes">): string[] {
  const routes = pkg.routes ?? [];
  if (routes.length === 0) return [];
  if (!/^[a-z][a-z0-9-]*$/.test(pkg.name)) return [`package name "${pkg.name}" cannot be used in a path`];
  const prefix = `/v1/${pkg.name}/`;
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const route of routes) {
    const label = `${String(route.method)} ${String(route.path)}`;
    if (route.method !== "GET" && route.method !== "POST") problems.push(`${label}: method must be GET or POST`);
    if (typeof route.path !== "string" || !route.path.startsWith(prefix) || !/^[a-z0-9]+(?:[-/][a-z0-9]+)*$/.test(route.path.slice(prefix.length))) {
      problems.push(`${label}: path must be ${prefix} followed by lowercase letters, digits, "-" or "/"`);
    }
    if (typeof route.handle !== "function") problems.push(`${label}: handle must be a function`);
    if (seen.has(label)) problems.push(`${label}: registered twice`);
    seen.add(label);
  }
  return problems;
}

/** Each lane package exports one of these as `createToolPackage`. */
export type ToolPackageFactory = (host: HostServices) => ToolPackage | Promise<ToolPackage>;
