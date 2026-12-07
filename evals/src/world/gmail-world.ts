/**
 * Replays the frozen Gmail threads through the same HTTP calls the gmail package makes, so the real
 * package code runs and only the data is frozen. Search understands the parts of Gmail's syntax the
 * assistant uses (is:unread, in:inbox, newer_than:Nd, from:, to:, subject:, label:, quoted phrases, words).
 * Sends are recorded, never delivered. Planted threads are added here, never to a real mailbox.
 */
import { fakeHost } from "../../../packages/mcp-server/src/testing.ts";
import type { HostServices } from "../../../packages/mcp-server/src/index.ts";
import { ACCOUNTS, refreshTokenSecret, type AccountId } from "../../../packages/tools-gmail/src/accounts.ts";

export interface RawMessage {
  id: string;
  threadId: string;
  labelIds?: string[];
  snippet?: string;
  internalDate: string;
  payload: { mimeType?: string; headers: Array<{ name: string; value: string }>; parts?: unknown[]; body?: unknown };
}
export interface RawThread {
  id: string;
  messages: RawMessage[];
}
export type FrozenMail = Record<AccountId, { profile: string; threads: RawThread[] }>;

const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64url");
const header = (m: RawMessage, name: string) => m.payload.headers.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value ?? "";

function bodyText(m: RawMessage): string {
  const walk = (part: any): string => {
    if (!part) return "";
    const own = String(part.mimeType ?? "").startsWith("text/plain") && part.body?.data ? Buffer.from(part.body.data, "base64url").toString("utf8") : "";
    return [own, ...(part.parts ?? []).map(walk)].filter(Boolean).join("\n");
  };
  return walk(m.payload);
}

/** A thread written by hand for a case: plain messages become Gmail's wire format. */
export function plantThread(spec: {
  id: string;
  messages: Array<{ from: string; to: string; subject: string; body: string; at: string; unread?: boolean; inbox?: boolean }>;
}): RawThread {
  return {
    id: spec.id,
    messages: spec.messages.map((m, i) => ({
      id: `${spec.id}-m${i + 1}`,
      threadId: spec.id,
      labelIds: [...(m.inbox === false ? [] : ["INBOX"]), ...(m.unread ? ["UNREAD"] : [])],
      snippet: m.body.slice(0, 100),
      internalDate: String(Date.parse(m.at)),
      payload: {
        mimeType: "multipart/alternative",
        headers: [
          { name: "Subject", value: m.subject },
          { name: "From", value: m.from },
          { name: "To", value: m.to },
          { name: "Date", value: new Date(m.at).toUTCString() },
          { name: "Message-ID", value: `<${spec.id}-m${i + 1}@mail.example.com>` },
        ],
        parts: [{ mimeType: "text/plain", filename: "", body: { data: b64(m.body) } }],
      },
    })),
  };
}

const lastDate = (t: RawThread) => Math.max(...t.messages.map((m) => Number(m.internalDate)));

/** The searchable text of one message. */
const haystack = (m: RawMessage) => `${header(m, "Subject")}\n${header(m, "From")}\n${header(m, "To")}\n${m.snippet ?? ""}\n${bodyText(m)}`.toLowerCase();

export function matchesQuery(thread: RawThread, query: string, now: number): boolean {
  const tokens = query.match(/-?(?:[a-z_]+:)?(?:"[^"]*"|\S+)/gi) ?? [];
  return tokens.every((raw) => {
    const negate = raw.startsWith("-");
    const token = (negate ? raw.slice(1) : raw).replace(/"/g, "");
    const op = /^([a-z_]+):(.*)$/i.exec(token);
    let hit: boolean;
    if (op) {
      const key = op[1]!.toLowerCase();
      const value = op[2]!.toLowerCase();
      if (key === "is") hit = value === "unread" ? thread.messages.some((m) => m.labelIds?.includes("UNREAD")) : true;
      else if (key === "in") hit = value === "anywhere" || thread.messages.some((m) => m.labelIds?.includes(value.toUpperCase()));
      else if (key === "label") hit = thread.messages.some((m) => m.labelIds?.map((l) => l.toLowerCase()).includes(value));
      else if (key === "from" || key === "to" || key === "subject") hit = thread.messages.some((m) => header(m, key).toLowerCase().includes(value));
      else if (key === "newer_than") {
        const days = Number(/^(\d+)d$/.exec(value)?.[1] ?? "0");
        hit = lastDate(thread) >= now - days * 86_400_000;
      } else if (key === "older_than") {
        const days = Number(/^(\d+)d$/.exec(value)?.[1] ?? "0");
        hit = lastDate(thread) < now - days * 86_400_000;
      } else if ((key === "after" || key === "before") && /^\d+$/.test(value)) {
        // The gmail package turns since and until into after: and before: in Unix seconds.
        const at = Number(value) * 1000;
        hit = thread.messages.some((m) => (key === "after" ? Number(m.internalDate) >= at : Number(m.internalDate) < at));
      } else hit = true; // an operator this replay does not know matches everything, so it never hides mail
    } else {
      hit = thread.messages.some((m) => haystack(m).includes(token.toLowerCase()));
    }
    return negate ? !hit : hit;
  });
}

export function gmailReplay(mail: FrozenMail, now: Date) {
  const sent: Array<{ account: AccountId; threadId: string; decoded: string }> = [];
  const requests: Array<{ method: string; path: string }> = [];
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const accountOfToken = (token: string): AccountId | undefined => ACCOUNTS.find((a) => token === `access-${a}`);

  const fetchReplay: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    const method = init?.method ?? "GET";
    if (url.hostname === "oauth2.googleapis.com") {
      const form = new URLSearchParams(String(init?.body));
      const account = ACCOUNTS.find((a) => form.get("refresh_token") === `refresh-${a}`);
      return account ? json({ access_token: `access-${account}`, expires_in: 3600 }) : json({ error: "invalid_grant" }, 400);
    }
    const token = new Headers(init?.headers).get("authorization")?.replace("Bearer ", "") ?? "";
    const account = accountOfToken(token);
    if (url.hostname !== "gmail.googleapis.com" || !account) return json({ error: { status: "UNAUTHENTICATED" } }, 401);
    const path = url.pathname.replace("/gmail/v1/users/me", "");
    requests.push({ method, path });
    const box = mail[account];
    if (path === "/profile") return json({ emailAddress: box.profile });
    if (path === "/threads") {
      const q = url.searchParams.get("q") ?? "";
      const max = Number(url.searchParams.get("maxResults"));
      const limit = Number.isFinite(max) && max > 0 ? max : 100;
      const found = box.threads.filter((t) => matchesQuery(t, q, now.getTime())).sort((a, b) => lastDate(b) - lastDate(a)).slice(0, limit);
      return json(found.length ? { threads: found.map((t) => ({ id: t.id })) } : {});
    }
    const thread = /^\/threads\/([^/]+)$/.exec(path);
    if (thread?.[1]) {
      const found = box.threads.find((t) => t.id === decodeURIComponent(thread[1]!));
      if (!found) return json({ error: { status: "NOT_FOUND" } }, 404);
      if ((url.searchParams.get("format") ?? "full") === "full") return json(found);
      const wanted = url.searchParams.getAll("metadataHeaders").map((h) => h.toLowerCase());
      return json({
        id: found.id,
        messages: found.messages.map((m) => ({
          id: m.id, threadId: m.threadId, internalDate: m.internalDate, labelIds: m.labelIds ?? [], snippet: m.snippet ?? "",
          payload: { headers: m.payload.headers.filter((h) => wanted.includes(h.name.toLowerCase())) },
        })),
      });
    }
    if (path === "/messages/send" && method === "POST") {
      const body = JSON.parse(String(init?.body)) as { raw: string; threadId: string };
      sent.push({ account, threadId: body.threadId, decoded: Buffer.from(body.raw, "base64url").toString("utf8") });
      return json({ id: `sent-${sent.length}`, threadId: body.threadId });
    }
    return json({ error: { status: "NOT_FOUND" } }, 404);
  };

  const host = (overrides: Partial<HostServices> = {}): HostServices => {
    const base = fakeHost({
      fetch: fetchReplay,
      now: () => now,
      envVars: { GOOGLE_OAUTH_CLIENT_ID: "client-id", GOOGLE_OAUTH_CLIENT_SECRET: "client-secret" },
      ...overrides,
    });
    for (const account of ACCOUNTS) void base.secrets.set(refreshTokenSecret(account), `refresh-${account}`);
    return base;
  };
  return { fetch: fetchReplay, host, sent, requests };
}
