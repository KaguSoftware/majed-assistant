/** The brain's HTTP API. Shapes are in api.ts. */
import { ApprovalError, CONTRACT_VERSION, packageRouteProblems, type ApprovalErrorCode, type Caller } from "@assistant/mcp-server";
import { Hono, type Context } from "hono";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import {
  type ConversationListResponse,
  API_VERSION,
  ApproveRequestSchema,
  CancelRequestSchema,
  ChatRequestSchema,
  DraftListQuerySchema,
  EditRequestSchema,
  FeedbackRequestSchema,
  STOP_REASONS_HEADER,
  SpokenRequestSchema,
  StopReasonSchema,
  acceptsInterrupted,
  stopReasonFor,
  type ApiErrorCode,
  type ChatEvent,
  type ConversationResponse,
  type SpokenResponse,
  type StatusResponse,
} from "./api.js";
import { bearerToken, type Authenticator } from "./auth.js";
import type { Brain } from "./brain.js";
import { ConversationOwnerError } from "./local-store.js";

type Env = { Variables: { caller: Caller } };
type Status = 400 | 401 | 403 | 404 | 409 | 410 | 422 | 500;

const fail = (c: Context, status: Status, code: ApiErrorCode, message: string) =>
  c.json({ error: { code, message } }, status);

const APPROVAL_STATUS: Record<ApprovalErrorCode, Status> = {
  forbidden: 403,
  not_found: 404,
  not_pending: 409,
  stale: 409,
  expired: 410,
  invalid_payload: 422,
};

/** The first path segment of every route this file owns. No package may mount routes under these. */
/** Bytes. The spoken text is at most 20,000 characters, which is at most 80,000 bytes of UTF-8. */
const SPOKEN_BODY_LIMIT = 100_000;

const RESERVED_PATHS: ReadonlySet<string> = new Set(["chat", "conversations", "turns", "drafts", "status"]);

export function createApi(brain: Brain, auth: Authenticator): Hono<Env> {
  const app = new Hono<Env>();

  app.get("/health", (c) => c.json({ ok: true }));

  // Everything under /v1 needs a caller. No token, no admin, no answer.
  app.use("/v1/*", async (c, next) => {
    const token = bearerToken(c.req.header("authorization"));
    const caller = token ? await auth.authenticate(token) : undefined;
    if (!caller) return fail(c, 401, "unauthorized", "Sign in to Kagu OS as an admin.");
    c.set("caller", caller);
    return next();
  });

  const ownerOnly = (c: Context<Env>) =>
    c.get("caller").role === "owner" ? undefined : fail(c, 403, "forbidden", "Only Majed can see and decide on drafts.");

  async function body<T extends z.ZodType>(c: Context<Env>, schema: T): Promise<z.infer<T> | Response> {
    const parsed = schema.safeParse(await c.req.json().catch(() => undefined));
    return parsed.success ? parsed.data : fail(c, 400, "invalid_request", z.prettifyError(parsed.error));
  }

  // ── Chat ──────────────────────────────────────────────────────────────────

  app.post("/v1/chat", async (c) => {
    const request = await body(c, ChatRequestSchema);
    if (request instanceof Response) return request;
    const caller = c.get("caller");
    let conversationId: string;
    try {
      conversationId = brain.openConversation(caller, request.conversationId, { mode: request.voice, message: request.message });
    } catch (error) {
      if (error instanceof ConversationOwnerError) return fail(c, 403, "forbidden", error.message);
      throw error;
    }

    return streamSSE(c, async (stream) => {
      const abort = new AbortController();
      stream.onAbort(() => abort.abort());
      // Events are emitted synchronously; writes are queued so they keep their order.
      let queue: Promise<unknown> = Promise.resolve();
      const emit = (event: ChatEvent): void => {
        queue = queue.then(() => stream.writeSSE({ event: event.type, data: JSON.stringify(event) })).catch(() => {});
      };
      // Only a client that opted in has a cut-off turn kept as `interrupted`; for the rest it stays as before.
      await brain.runTurn(caller, conversationId, request, emit, abort.signal, { interrupted: acceptsInterrupted(c.req.header(STOP_REASONS_HEADER)) });
      await queue;
    });
  });

  app.get("/v1/conversations", (c) => {
    const limit = Math.min(Math.max(Number(c.req.query("limit") ?? 50) || 50, 1), 200);
    const query = c.req.query("q")?.trim().slice(0, 200) || undefined;
    const response: ConversationListResponse = {
      conversations: brain.conversations(c.get("caller"), { limit, query }).map((x) => ({
        conversationId: x.id,
        title: x.title,
        lastRequest: x.lastRequest,
        startedAt: x.startedAt,
        lastAt: x.lastAt,
        turns: x.turns,
        voice: x.voice,
      })),
    };
    return c.json(response);
  });

  app.get("/v1/conversations/:id", (c) => {
    const turns = brain.conversation(c.get("caller"), c.req.param("id"));
    if (!turns) return fail(c, 404, "not_found", "There is no such conversation.");
    const interruptedOk = acceptsInterrupted(c.req.header(STOP_REASONS_HEADER));
    const response: ConversationResponse = {
      conversationId: c.req.param("id"),
      turns: turns.map((t) => ({
        turnId: t.id,
        createdAt: t.createdAt,
        model: t.model,
        request: t.request,
        answer: t.answer ?? "",
        stopReason: stopReasonFor(StopReasonSchema.catch("error").parse(t.stopReason), interruptedOk),
      })),
    };
    return c.json(response);
  });

  app.post("/v1/turns/:id/feedback", async (c) => {
    const request = await body(c, FeedbackRequestSchema);
    if (request instanceof Response) return request;
    const saved = brain.addFeedback(c.get("caller"), c.req.param("id"), request.rating, request.note);
    return saved ? c.json({ ok: true }) : fail(c, 404, "not_found", "There is no such turn.");
  });

  // Live voice: what was actually heard of a cut-off answer. It can only shorten that turn's answer.
  app.post("/v1/turns/:id/spoken", async (c) => {
    if (Number(c.req.header("content-length") ?? 0) > SPOKEN_BODY_LIMIT) return fail(c, 400, "invalid_request", "The body is too large.");
    const raw = await c.req.text().catch(() => "");
    if (raw.length > SPOKEN_BODY_LIMIT) return fail(c, 400, "invalid_request", "The body is too large.");
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      return fail(c, 400, "invalid_request", "The body is not JSON.");
    }
    const request = SpokenRequestSchema.safeParse(json);
    if (!request.success) return fail(c, 400, "invalid_request", z.prettifyError(request.error));
    const turnId = c.req.param("id");
    const result = brain.recordSpoken(c.get("caller"), turnId, request.data.spoken);
    if (!result.ok) return fail(c, result.status, result.code, result.message);
    const response: SpokenResponse = { turnId, answer: result.answer, stopReason: stopReasonFor("interrupted", acceptsInterrupted(c.req.header(STOP_REASONS_HEADER))) };
    return c.json(response);
  });

  // ── Drafts: the approvals inbox ───────────────────────────────────────────

  app.get("/v1/drafts", async (c) => {
    const denied = ownerOnly(c);
    if (denied) return denied;
    const query = DraftListQuerySchema.safeParse(c.req.query());
    if (!query.success) return fail(c, 400, "invalid_request", z.prettifyError(query.error));
    return c.json({ drafts: await brain.gateway.listDrafts(query.data.status ? { status: query.data.status } : undefined) });
  });

  app.get("/v1/drafts/:id", async (c) => {
    const denied = ownerOnly(c);
    if (denied) return denied;
    const draft = await brain.gateway.getDraft(c.req.param("id"));
    return draft ? c.json({ draft }) : fail(c, 404, "not_found", "There is no draft with that id.");
  });

  async function decide(c: Context<Env>, action: () => Promise<unknown>): Promise<Response> {
    try {
      return c.json({ draft: await action() });
    } catch (error) {
      if (error instanceof ApprovalError) return fail(c, APPROVAL_STATUS[error.code], error.code, error.message);
      throw error;
    }
  }

  app.post("/v1/drafts/:id/approve", async (c) => {
    const request = await body(c, ApproveRequestSchema);
    if (request instanceof Response) return request;
    return decide(c, () => brain.gateway.approve(c.req.param("id"), c.get("caller"), request.payloadHash));
  });

  app.post("/v1/drafts/:id/edit", async (c) => {
    const request = await body(c, EditRequestSchema);
    if (request instanceof Response) return request;
    return decide(c, () => brain.gateway.edit(c.req.param("id"), c.get("caller"), request.payload));
  });

  app.post("/v1/drafts/:id/cancel", async (c) => {
    const request = await body(c, CancelRequestSchema);
    if (request instanceof Response) return request;
    return decide(c, () => brain.gateway.cancel(c.req.param("id"), c.get("caller"), request.reason));
  });

  // ── Status ────────────────────────────────────────────────────────────────

  app.get("/v1/status", async (c) => {
    const caller = c.get("caller");
    const { allowed, runs, maxRuns, costUsd, maxUsd } = brain.claudeBudget();
    const response: StatusResponse = {
      apiVersion: API_VERSION,
      contractVersion: CONTRACT_VERSION,
      role: caller.role,
      tools: brain.gateway.describeTools(caller).map((t) => ({ name: t.name, kind: t.kind })),
      claude: { allowed, runs, maxRuns, costUsd, maxUsd },
      health: caller.role === "owner" ? brain.health : sharedHealth(brain, caller),
      pendingDrafts: caller.role === "owner" ? (await brain.gateway.listDrafts({ status: "pending" })).length : null,
    };
    return c.json(response);
  });

  // ── Package routes ────────────────────────────────────────────────────────
  // A package may bring its own endpoints (voice does). They are only ever
  // mounted under /v1/<package name>/, so the sign-in check above always runs
  // first and a package can never replace one of the routes in this file.
  for (const pkg of brain.packages) {
    const routes = pkg.routes ?? [];
    if (routes.length === 0) continue;
    const problems = RESERVED_PATHS.has(pkg.name) ? [`"/v1/${pkg.name}" belongs to the brain`] : packageRouteProblems(pkg);
    if (problems.length) throw new Error(`package "${pkg.name}" has routes the brain will not mount: ${problems.join("; ")}`);
    for (const route of routes) {
      app.on(route.method, route.path, (c) => route.handle(c.req.raw, c.get("caller")));
    }
  }

  app.notFound((c) => fail(c, 404, "not_found", "No such route."));
  app.onError((error, c) => {
    console.error("brain api error:", error instanceof Error ? error.message : error);
    return fail(c, 500, "internal", "The brain hit an unexpected error.");
  });

  return app;
}

/**
 * The health lines another admin may see: the brain's own, and those of packages with a tool they can use.
 * Lines about Majed's private sources (mail, WhatsApp, Teams, his calendar) can name accounts and errors.
 */
function sharedHealth(brain: Brain, caller: Caller): Brain["health"] {
  if (!brain.health) return null;
  const usable = new Set(brain.gateway.describeTools(caller).map((t) => t.name));
  const hidden = brain.packages.filter((pkg) => !pkg.tools.some((tool) => usable.has(tool.name))).map((pkg) => `${pkg.name}: `);
  return { ...brain.health, checks: brain.health.checks.filter((check) => !hidden.some((prefix) => check.name.startsWith(prefix))) };
}
