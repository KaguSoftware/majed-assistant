/**
 * A fake Kagu OS REST API (PostgREST) over in-memory tables, for unit tests.
 * It records every request, so tests can check what would have left the Mac.
 */
import { randomUUID } from "node:crypto";
import { fakeHost } from "@assistant/mcp-server/testing";
import type { HostServices } from "@assistant/mcp-server";

export type Row = Record<string, unknown>;

export interface RecordedRequest {
  method: string;
  table: string;
  params: URLSearchParams;
  body: Row | undefined;
  headers: Record<string, string>;
}

export const SUPABASE_URL = "https://kaguos.example.supabase.co";

export function makeJwt(claims: Record<string, unknown>): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${part({ alg: "HS256", typ: "JWT" })}.${part(claims)}.signature`;
}

export const MAJED_ID = "0b6f7c1e-1111-4a6b-9c1d-000000000001";
export const ANON_KEY = makeJwt({ role: "anon", iss: "supabase" });
export const MAJED_TOKEN = makeJwt({ role: "authenticated", sub: MAJED_ID });

export class FakeKaguos {
  readonly requests: RecordedRequest[] = [];
  /** Set to make the next write fail as if row-level security refused it. */
  failNextWrite = false;

  constructor(readonly tables: Record<string, Row[]>) {}

  /** Requests that would have changed Kagu OS. */
  get writes(): RecordedRequest[] {
    return this.requests.filter((r) => r.method !== "GET");
  }

  get tablesTouched(): Set<string> {
    return new Set(this.requests.map((r) => r.table));
  }

  readonly fetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const match = /^\/rest\/v1\/([a-z_]+)$/.exec(url.pathname);
    const method = init?.method ?? "GET";
    const headers = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>));
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Row) : undefined;
    if (!match?.[1]) return json(404, { message: "not found" });
    const table = match[1];
    this.requests.push({ method, table, params: url.searchParams, body, headers });

    const rows = (this.tables[table] ??= []);
    if (method === "GET") {
      let found = rows.filter((row) => matches(row, url.searchParams));
      const order = url.searchParams.get("order");
      if (order) {
        for (const clause of order.split(",").reverse()) {
          const [column = "", dir] = clause.split(".");
          found = [...found].sort((a, b) => compare(a[column], b[column]) * (dir === "desc" ? -1 : 1));
        }
      }
      const limit = Number(url.searchParams.get("limit") ?? "1000");
      const columns = (url.searchParams.get("select") ?? "").split(",");
      return json(200, found.slice(0, limit).map((row) => Object.fromEntries(columns.map((c) => [c, row[c] ?? null]))));
    }
    if (this.failNextWrite) {
      this.failNextWrite = false;
      return json(403, { message: "new row violates row-level security policy" });
    }
    if (method === "POST" && body) {
      const row = { id: randomUUID(), ...body };
      rows.push(row);
      return json(201, [{ id: row.id }]);
    }
    if (method === "PATCH" && body) {
      const changed = rows.filter((row) => matches(row, url.searchParams));
      for (const row of changed) Object.assign(row, body);
      return json(200, changed.map((row) => ({ id: row["id"] })));
    }
    return json(405, { message: `${method} is not allowed` });
  };

  host(overrides: Partial<HostServices> & { envVars?: Record<string, string> } = {}): HostServices {
    return fakeHost({
      envVars: { KAGUOS_SUPABASE_URL: SUPABASE_URL, KAGUOS_SUPABASE_ANON_KEY: ANON_KEY },
      fetch: this.fetch,
      kaguos: { accessToken: async () => MAJED_TOKEN },
      ...overrides,
    });
  }
}

const RESERVED = new Set(["select", "order", "limit"]);

function matches(row: Row, params: URLSearchParams): boolean {
  for (const [column, filter] of params) {
    if (RESERVED.has(column)) continue;
    const dot = filter.indexOf(".");
    const op = filter.slice(0, dot);
    const raw = filter.slice(dot + 1);
    const value = row[column];
    const text = value === null || value === undefined ? null : String(value);
    switch (op) {
      case "eq":
        if (text !== raw) return false;
        break;
      case "neq":
        if (text === raw) return false;
        break;
      case "is":
        if (raw === "null" ? value !== null && value !== undefined : text !== raw) return false;
        break;
      case "in": {
        const list = [...raw.slice(1, -1).matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => (m[1] ?? "").replace(/\\(.)/g, "$1"));
        if (text === null || !list.includes(text)) return false;
        break;
      }
      case "ilike": {
        const term = raw.replace(/^\*|\*$/g, "").toLowerCase();
        if (text === null || !text.toLowerCase().includes(term)) return false;
        break;
      }
      case "gt":
        if (text === null || !(text > raw)) return false;
        break;
      case "gte":
        if (text === null || !(text >= raw)) return false;
        break;
      case "lt":
        if (text === null || !(text < raw)) return false;
        break;
      case "lte":
        if (text === null || !(text <= raw)) return false;
        break;
      default:
        throw new Error(`fake PostgREST: unsupported filter ${filter}`);
    }
  }
  return true;
}

function compare(a: unknown, b: unknown): number {
  if (a === b) return 0;
  if (a === null || a === undefined) return 1;
  if (b === null || b === undefined) return -1;
  return (a as string | number) < (b as string | number) ? -1 : 1;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}
