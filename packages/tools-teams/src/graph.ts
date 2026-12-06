/** A small Microsoft Graph client: bearer token, size and time limits, and every response checked by zod. */
import { z } from "zod";
import type { TeamsAuth } from "./auth.js";
import type { HostServices } from "@assistant/mcp-server";

export const GRAPH_BASE = "https://graph.microsoft.com/v1.0";

export class GraphError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** Graph's own error code, such as "Forbidden" or "InvalidAuthenticationToken". */
    readonly code?: string,
  ) {
    super(message);
    this.name = "GraphError";
  }
}

/** Ids are opaque tokens. Refuse anything that could change the request path. */
export const idField = z.string().regex(/^[A-Za-z0-9:@._=!-]{1,300}$/, "not a Graph id");

const ErrorBody = z.object({ error: z.object({ code: z.string().optional() }).optional() });
const PageBody = z.object({ value: z.array(z.unknown()), "@odata.nextLink": z.string().optional() });

export type Query = Record<string, string | number>;

export class GraphClient {
  constructor(
    private readonly host: Pick<HostServices, "fetch">,
    private readonly auth: TeamsAuth,
  ) {}

  private async send(method: "GET" | "POST", target: string, options: { query?: Query; headers?: Record<string, string>; body?: unknown } = {}): Promise<unknown> {
    const url = new URL(target.startsWith("https://") ? target : `${GRAPH_BASE}${target}`);
    // Only ever call Graph, even if a nextLink in a response points elsewhere.
    if (url.origin !== "https://graph.microsoft.com") throw new GraphError("Refused a link that does not point at Microsoft Graph.", 0);
    for (const [key, value] of Object.entries(options.query ?? {})) url.searchParams.set(key, String(value));
    const call = async (token: string) =>
      this.host.fetch(url, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/json",
          ...(options.body !== undefined ? { "content-type": "application/json" } : {}),
          ...options.headers,
        },
        ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
        signal: AbortSignal.timeout(30_000),
      });
    let response = await call((await this.auth.session()).token);
    if (response.status === 401) response = await call((await this.auth.session(true)).token);
    const body: unknown = await response.json().catch(() => undefined);
    if (!response.ok) {
      const code = ErrorBody.safeParse(body).data?.error?.code;
      throw new GraphError(`Microsoft Graph said ${response.status}${code ? ` ${code}` : ""}.`, response.status, code);
    }
    return body;
  }

  async get<S extends z.ZodType>(path: string, schema: S, options: { query?: Query; headers?: Record<string, string> } = {}): Promise<z.infer<S>> {
    const parsed = schema.safeParse(await this.send("GET", path, options));
    if (!parsed.success) throw new GraphError("Microsoft Graph returned an unexpected response.", 0);
    return parsed.data;
  }

  /** Follows `@odata.nextLink` for up to `maxPages` pages. Items that do not match the schema are skipped. */
  async list<S extends z.ZodType>(path: string, item: S, options: { query?: Query; headers?: Record<string, string>; maxPages?: number } = {}): Promise<Array<z.infer<S>>> {
    const out: Array<z.infer<S>> = [];
    let target: string | undefined = path;
    let query = options.query;
    for (let page = 0; target && page < (options.maxPages ?? 3); page++) {
      const body = PageBody.safeParse(await this.send("GET", target, { ...(query ? { query } : {}), ...(options.headers ? { headers: options.headers } : {}) }));
      if (!body.success) throw new GraphError("Microsoft Graph returned an unexpected response.", 0);
      for (const raw of body.data.value) {
        const parsed = item.safeParse(raw);
        if (parsed.success) out.push(parsed.data);
      }
      target = body.data["@odata.nextLink"];
      query = undefined; // the next link already carries its query
    }
    return out;
  }

  async post<S extends z.ZodType>(path: string, body: unknown, schema: S): Promise<z.infer<S>> {
    const parsed = schema.safeParse(await this.send("POST", path, { body }));
    if (!parsed.success) throw new GraphError("Microsoft Graph returned an unexpected response.", 0);
    return parsed.data;
  }
}
