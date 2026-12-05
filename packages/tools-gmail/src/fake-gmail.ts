/** A fake Google: OAuth token endpoint plus the Gmail calls this package makes. No network. */
import type { AccountId } from "./accounts.js";
import { ACCOUNTS, refreshTokenSecret } from "./accounts.js";
import type { HostServices } from "@assistant/mcp-server";
import { fakeHost } from "@assistant/mcp-server/testing";

export interface FakeMessage {
  id: string;
  from: string;
  to: string;
  cc?: string;
  replyTo?: string;
  subject: string;
  date?: string;
  messageId?: string;
  references?: string;
  body: string;
  html?: string;
  labels?: string[];
  at: number;
}

export interface SentMail {
  account: AccountId;
  threadId: string;
  raw: string;
  decoded: string;
}

const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64url");

function toGmail(m: FakeMessage, threadId: string, format: string, wanted: string[]) {
  const all = [
    ["Subject", m.subject],
    ["From", m.from],
    ["To", m.to],
    ["Cc", m.cc],
    ["Reply-To", m.replyTo],
    ["Date", m.date ?? "Mon, 7 Dec 2026 09:00:00 +0000"],
    ["Message-ID", m.messageId ?? `<${m.id}@mail.example.com>`],
    ["References", m.references],
  ].filter((h): h is [string, string] => h[1] !== undefined);
  const headers = format === "metadata" ? all.filter(([n]) => wanted.includes(n)) : all;
  const base = { id: m.id, threadId, internalDate: String(m.at), labelIds: m.labels ?? [], snippet: m.body.slice(0, 80) };
  if (format === "metadata") return { ...base, payload: { headers: headers.map(([name, value]) => ({ name, value })) } };
  const parts = [
    { mimeType: "text/plain", filename: "", body: { data: b64(m.body) } },
    ...(m.html ? [{ mimeType: "text/html", filename: "", body: { data: b64(m.html) } }] : []),
  ];
  return {
    ...base,
    payload: {
      mimeType: "multipart/alternative",
      headers: headers.map(([name, value]) => ({ name, value })),
      parts: m.body ? parts : parts.slice(1),
    },
  };
}

export const ADDRESSES: Record<AccountId, string> = {
  personal: "majed@personal.example",
  bau: "majed@bau.example",
  kagu: "majed@kagu.example",
};

export function fakeGoogle(
  mailboxes: Partial<Record<AccountId, Record<string, FakeMessage[]>>>,
  options: { signedIn?: AccountId[]; expired?: AccountId[] } = {},
) {
  const requests: Array<{ method: string; url: URL; account?: AccountId }> = [];
  const sent: SentMail[] = [];
  const signedIn = options.signedIn ?? [...ACCOUNTS];
  const accountOfToken = (token: string): AccountId | undefined => ACCOUNTS.find((a) => token === `access-${a}`);

  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  const fetchFake: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    const method = init?.method ?? "GET";
    if (url.hostname === "oauth2.googleapis.com") {
      requests.push({ method, url });
      const form = new URLSearchParams(String(init?.body));
      const account = ACCOUNTS.find((a) => form.get("refresh_token") === `refresh-${a}`);
      if (!account || options.expired?.includes(account)) return json({ error: "invalid_grant" }, 400);
      return json({ access_token: `access-${account}`, expires_in: 3600 });
    }
    const token = new Headers(init?.headers).get("authorization")?.replace("Bearer ", "") ?? "";
    const account = accountOfToken(token);
    requests.push({ method, url, ...(account ? { account } : {}) });
    if (url.hostname !== "gmail.googleapis.com" || !account) return json({ error: { status: "UNAUTHENTICATED" } }, 401);

    const box = mailboxes[account] ?? {};
    const path = url.pathname.replace("/gmail/v1/users/me", "");
    if (path === "/profile") return json({ emailAddress: ADDRESSES[account] });
    if (path === "/threads") {
      const q = (url.searchParams.get("q") ?? "").toLowerCase();
      const ids = Object.entries(box)
        .filter(([, ms]) => ms.some((m) => `${m.subject} ${m.body} ${m.from}`.toLowerCase().includes(q) || q === "is:unread"))
        .map(([id]) => ({ id }));
      return json(ids.length ? { threads: ids } : {});
    }
    const thread = /^\/threads\/([^/]+)$/.exec(path);
    if (thread?.[1]) {
      const id = decodeURIComponent(thread[1]);
      const ms = box[id];
      if (!ms) return json({ error: { status: "NOT_FOUND" } }, 404);
      const format = url.searchParams.get("format") ?? "full";
      return json({ id, messages: ms.map((m) => toGmail(m, id, format, url.searchParams.getAll("metadataHeaders"))) });
    }
    if (path === "/messages/send" && method === "POST") {
      const body = JSON.parse(String(init?.body)) as { raw: string; threadId: string };
      sent.push({ account, threadId: body.threadId, raw: body.raw, decoded: Buffer.from(body.raw, "base64url").toString("utf8") });
      return json({ id: `sent-${sent.length}`, threadId: body.threadId });
    }
    return json({ error: { status: "NOT_FOUND" } }, 404);
  };

  const host = (overrides: Partial<HostServices> = {}): HostServices => {
    const base = fakeHost({
      fetch: fetchFake,
      envVars: { GOOGLE_OAUTH_CLIENT_ID: "client-id", GOOGLE_OAUTH_CLIENT_SECRET: "client-secret" },
      ...overrides,
    });
    for (const account of signedIn) void base.secrets.set(refreshTokenSecret(account), `refresh-${account}`);
    return base;
  };

  return { host, requests, sent, fetch: fetchFake };
}

export const INBOX: Record<string, FakeMessage[]> = {
  "1a2b3c": [
    {
      id: "m1",
      from: '"Parsa Rahimi" <parsa@example.com>',
      to: ADDRESSES.personal,
      subject: "Invoice for November",
      body: "Hi Majed, can you send the November invoice by Friday?",
      labels: ["INBOX", "UNREAD"],
      at: 1_000,
    },
    {
      id: "m2",
      from: ADDRESSES.personal,
      to: "Parsa Rahimi <parsa@example.com>",
      subject: "Re: Invoice for November",
      body: "Sure, will do.",
      at: 2_000,
    },
    {
      id: "m3",
      from: '"Rahimi, Parsa" <parsa@example.com>',
      to: `${ADDRESSES.personal}, Lina <lina@example.com>`,
      cc: "Omar <omar@example.com>",
      replyTo: "accounts@example.com",
      subject: "Re: Invoice for November",
      body: "Thanks. Also مرحبا, please add the VAT number.",
      labels: ["INBOX", "UNREAD"],
      messageId: "<m3@mail.example.com>",
      references: "<m1@mail.example.com>",
      at: 3_000,
    },
  ],
};
