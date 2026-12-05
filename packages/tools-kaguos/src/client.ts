/**
 * The only way this package talks to Kagu OS: Supabase's REST API (PostgREST),
 * signed in as Majed with his own session, never the service role key.
 *
 * Every request is checked against the allowlist before it is sent. There is
 * no delete, no `*` select, no embedded resources, and an update always
 * matches one row by id.
 */
import { z } from "zod";
import { assertReadable, assertWritable, OffLimitsError, type ReadTable, type WriteTable } from "./allowlist.js";

export type FilterOp = "eq" | "neq" | "gt" | "gte" | "lt" | "lte" | "in" | "is" | "ilike";
export type FilterValue = string | number | boolean | null | readonly (string | number)[];

export interface Filter {
  column: string;
  op: FilterOp;
  value: FilterValue;
}

export interface SelectOptions {
  filters?: readonly Filter[];
  order?: readonly { column: string; ascending?: boolean }[];
  limit?: number;
}

export interface KaguosClientOptions {
  url: string;
  anonKey: string;
  accessToken: () => Promise<string>;
  fetch: typeof fetch;
  signal?: AbortSignal;
}

export class KaguosError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "KaguosError";
  }
}

type RowSchema = z.ZodObject<z.ZodRawShape>;

const MAX_ROWS = 500;
const TIMEOUT_MS = 20_000;
const UUID = z.uuid();
const IdRow = z.object({ id: z.string() });
const PostgrestError = z.object({ message: z.string().optional(), hint: z.string().nullish() });
const JwtClaims = z.object({ role: z.string().optional(), sub: z.string().optional() });

export class KaguosClient {
  private readonly url: string;

  constructor(private readonly options: KaguosClientOptions) {
    assertNotServiceRole(options.anonKey, "KAGUOS_SUPABASE_ANON_KEY");
    let parsed: URL;
    try {
      parsed = new URL(options.url);
    } catch {
      throw new KaguosError("KAGUOS_SUPABASE_URL is not a valid URL.");
    }
    if (parsed.protocol !== "https:" && parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") {
      throw new KaguosError("KAGUOS_SUPABASE_URL must use https.");
    }
    this.url = parsed.origin;
  }

  /** Majed's Kagu OS user id, read from his own session token. */
  async userId(): Promise<string> {
    return sessionClaims(await this.options.accessToken()).sub;
  }

  /** Reads rows. The columns are the keys of `schema`, and every row is checked against it. */
  async select<S extends RowSchema>(table: ReadTable, schema: S, options: SelectOptions = {}): Promise<z.infer<S>[]> {
    const columns = Object.keys(schema.shape);
    const filters = options.filters ?? [];
    const order = options.order ?? [];
    assertReadable(table, [...columns, ...filters.map((f) => f.column), ...order.map((o) => o.column)]);

    const params = new URLSearchParams({ select: columns.join(",") });
    for (const filter of filters) params.append(filter.column, encodeFilter(filter));
    if (order.length > 0) {
      params.set("order", order.map((o) => `${o.column}.${o.ascending === false ? "desc" : "asc"}`).join(","));
    }
    params.set("limit", String(Math.min(Math.max(1, Math.trunc(options.limit ?? MAX_ROWS)), MAX_ROWS)));

    const body = await this.request("GET", table, params);
    const rows = z.array(schema).safeParse(body);
    if (!rows.success) throw new KaguosError(`Kagu OS returned ${table} rows in an unexpected shape.`);
    return rows.data;
  }

  /** Inserts one row and returns its id. Only called from an approved draft. */
  async insert(table: WriteTable, row: Record<string, unknown>): Promise<string> {
    const set = definedColumns(row);
    assertWritable(table, "insert", Object.keys(set));
    const body = await this.request("POST", table, new URLSearchParams({ select: "id" }), set);
    const rows = z.array(IdRow).safeParse(body);
    const id = rows.success ? rows.data[0]?.id : undefined;
    if (!id) throw new KaguosError(`Kagu OS did not confirm the new ${table} row.`);
    return id;
  }

  /**
   * Changes one row, matched by id (plus any extra filters as a guard).
   * Only called from an approved draft. Throws if no row changed.
   */
  async update(
    table: WriteTable & ReadTable,
    id: string,
    patch: Record<string, unknown>,
    guards: readonly Filter[] = [],
  ): Promise<void> {
    if (!UUID.safeParse(id).success) throw new KaguosError("An update needs the row's id.");
    const set = definedColumns(patch, { keepNull: true });
    assertWritable(table, "update", Object.keys(set));
    assertReadable(table, guards.map((g) => g.column));

    const params = new URLSearchParams({ select: "id" });
    params.append("id", encodeFilter({ column: "id", op: "eq", value: id }));
    for (const guard of guards) params.append(guard.column, encodeFilter(guard));
    const body = await this.request("PATCH", table, params, set);
    const rows = z.array(IdRow).safeParse(body);
    if (!rows.success || rows.data.length !== 1) {
      throw new KaguosError(
        `Nothing changed in Kagu OS: the ${table} row was not found, has changed since the draft, or your account may not edit it.`,
      );
    }
  }

  private async request(
    method: "GET" | "POST" | "PATCH",
    table: string,
    params: URLSearchParams,
    body?: Record<string, unknown>,
  ): Promise<unknown> {
    const token = await this.options.accessToken();
    sessionClaims(token);
    const headers: Record<string, string> = {
      apikey: this.options.anonKey,
      authorization: `Bearer ${token}`,
      accept: "application/json",
    };
    if (body) {
      headers["content-type"] = "application/json";
      headers["prefer"] = "return=representation";
    }
    const signals = [AbortSignal.timeout(TIMEOUT_MS)];
    if (this.options.signal) signals.push(this.options.signal);

    let response: Response;
    try {
      response = await this.options.fetch(`${this.url}/rest/v1/${table}?${params.toString()}`, {
        method,
        headers,
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.any(signals),
      });
    } catch {
      throw new KaguosError("Could not reach Kagu OS. Check the network.");
    }
    const json: unknown = await response.json().catch(() => undefined);
    if (!response.ok) {
      const error = PostgrestError.safeParse(json);
      const reason = error.success ? error.data.message : undefined;
      if (response.status === 401) throw new KaguosError("Kagu OS refused the session. Sign in again with: pnpm run login");
      throw new KaguosError(`Kagu OS refused this (${response.status})${reason ? `: ${reason.slice(0, 200)}` : ""}.`);
    }
    return json;
  }
}

/**
 * Refuses anything that looks like the service role key: the new
 * `sb_secret_` keys, or a JWT whose role is `service_role`.
 */
export function assertNotServiceRole(key: string, name: string): void {
  if (key.startsWith("sb_secret_")) {
    throw new OffLimitsError(`${name} is a secret key. The assistant only signs in as Majed, never with the service role.`);
  }
  if (jwtClaims(key)?.role === "service_role") {
    throw new OffLimitsError(`${name} is the service role key. The assistant only signs in as Majed, never with it.`);
  }
}

/** The session must be a signed-in user's token, never the service role. */
function sessionClaims(token: string): { sub: string } {
  assertNotServiceRole(token, "The Kagu OS session");
  const claims = jwtClaims(token);
  if (claims?.role !== "authenticated" || !claims.sub || !UUID.safeParse(claims.sub).success) {
    throw new KaguosError("The Kagu OS session is not a signed-in user. Sign in again with: pnpm run login");
  }
  return { sub: claims.sub };
}

/** Reads a JWT's claims without verifying it; Supabase verifies it on every request. */
function jwtClaims(token: string): z.infer<typeof JwtClaims> | undefined {
  const part = token.split(".")[1];
  if (!part || token.split(".").length !== 3) return undefined;
  try {
    const claims = JwtClaims.safeParse(JSON.parse(Buffer.from(part, "base64url").toString("utf8")));
    return claims.success ? claims.data : undefined;
  } catch {
    return undefined;
  }
}

function definedColumns(row: Record<string, unknown>, options: { keepNull?: boolean } = {}): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(row).filter(([, v]) => v !== undefined && (options.keepNull || v !== null)),
  );
}

function encodeFilter(filter: Filter): string {
  const { op, value } = filter;
  if (op === "is") {
    if (value !== null && value !== true && value !== false) throw new KaguosError("`is` filters take null, true or false.");
    return `is.${String(value)}`;
  }
  if (op === "in") {
    if (!Array.isArray(value)) throw new KaguosError("`in` filters take a list.");
    return `in.(${value.map((v) => `"${String(v).replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`).join(",")})`;
  }
  if (Array.isArray(value) || value === null) throw new KaguosError(`\`${op}\` filters take a single value.`);
  if (op === "ilike") return `ilike.*${likeTerm(String(value))}*`;
  return `${op}.${String(value)}`;
}

/** Strips LIKE wildcards and PostgREST's `*`, so a search term is matched literally. */
export function likeTerm(term: string): string {
  return term.replace(/[%_*\\]/g, " ").trim();
}
