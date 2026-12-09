/** A small Gmail API client: one OAuth session per account, every response checked by zod. */
import type { HostServices } from "@assistant/mcp-server";
import { z } from "zod";
import { refreshTokenSecret, type AccountId } from "./accounts.js";
import type { Part } from "./mime.js";
import { GmailAuthError, oauthClientFrom, refreshAccessToken } from "./oauth.js";

export const GMAIL_BASE = "https://gmail.googleapis.com/gmail/v1/users/me";

export class GmailApiError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GmailApiError";
  }
}

const PartSchema: z.ZodType<Part> = z.lazy(() =>
  z.object({
    mimeType: z.string().optional(),
    filename: z.string().optional(),
    headers: z.array(z.object({ name: z.string(), value: z.string() })).optional(),
    body: z.object({ data: z.string().optional() }).optional(),
    parts: z.array(PartSchema).optional(),
  }),
);

export const MessageSchema = z.object({
  id: z.string(),
  threadId: z.string().optional(),
  internalDate: z.string().optional(),
  labelIds: z.array(z.string()).optional(),
  snippet: z.string().optional(),
  payload: PartSchema.optional(),
});
export type GmailMessage = z.infer<typeof MessageSchema>;

export const ThreadSchema = z.object({ id: z.string(), messages: z.array(MessageSchema).optional() });
export type GmailThread = z.infer<typeof ThreadSchema>;

const ThreadListSchema = z.object({ threads: z.array(z.object({ id: z.string() })).optional() });
const ProfileSchema = z.object({ emailAddress: z.string() });
const SentSchema = z.object({ id: z.string(), threadId: z.string() });

export type Query = Record<string, string | number | string[]>;

const RESET_CODES = new Set(["ECONNRESET", "EPIPE", "UND_ERR_SOCKET"]);

/** A timeout or a dropped connection: the request may have reached Gmail before the answer was lost. */
function mayHaveArrived(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === "TimeoutError" || error.name === "AbortError") return true;
  const code = (error.cause as { code?: unknown } | undefined)?.code;
  return typeof code === "string" && RESET_CODES.has(code);
}

export class GmailApi {
  private readonly tokens = new Map<AccountId, { token: string; expiresAt: number }>();
  private readonly profiles = new Map<AccountId, string>();

  constructor(private readonly host: Pick<HostServices, "fetch" | "secrets" | "env" | "now">) {}

  /** A fresh access token, or a GmailAuthError that says what to do. */
  async accessToken(account: AccountId, force = false): Promise<string> {
    const cached = this.tokens.get(account);
    if (!force && cached && cached.expiresAt - this.host.now().getTime() > 60_000) return cached.token;
    const client = oauthClientFrom(this.host.env);
    if (!client) throw new GmailAuthError("Google OAuth is not set up: set GOOGLE_OAUTH_CLIENT_ID and GOOGLE_OAUTH_CLIENT_SECRET.");
    const refreshToken = await this.host.secrets.get(refreshTokenSecret(account));
    if (!refreshToken) throw new GmailAuthError(`Gmail (${account}) is not signed in.`, true);
    try {
      const fresh = await refreshAccessToken({ fetch: this.host.fetch, client, refreshToken });
      this.tokens.set(account, { token: fresh.accessToken, expiresAt: this.host.now().getTime() + fresh.expiresIn * 1000 });
      return fresh.accessToken;
    } catch (error) {
      if (error instanceof GmailAuthError && error.needsSignIn) {
        throw new GmailAuthError(`Gmail (${account}) sign-in expired.`, true);
      }
      throw error;
    }
  }

  private async request<T extends z.ZodType>(
    account: AccountId,
    method: "GET" | "POST",
    path: string,
    schema: T,
    options: { query?: Query; body?: unknown; sends?: boolean } = {},
  ): Promise<z.infer<T>> {
    const url = new URL(`${GMAIL_BASE}${path}`);
    for (const [key, value] of Object.entries(options.query ?? {})) {
      for (const item of Array.isArray(value) ? value : [value]) url.searchParams.append(key, String(item));
    }
    const send = async (force: boolean) =>
      this.host.fetch(url, {
        method,
        headers: {
          authorization: `Bearer ${await this.accessToken(account, force)}`,
          ...(options.body ? { "content-type": "application/json" } : {}),
        },
        ...(options.body ? { body: JSON.stringify(options.body) } : {}),
        signal: AbortSignal.timeout(20_000),
      });

    let response: Response;
    try {
      response = await send(false);
      if (response.status === 401) response = await send(true);
    } catch (error) {
      if (error instanceof GmailAuthError) throw error;
      if (options.sends && mayHaveArrived(error)) {
        throw new GmailApiError(
          `Gmail (${account}) did not answer, so the mail may or may not have been sent. Check your Sent folder before trying again.`,
        );
      }
      throw new GmailApiError(`Could not reach Gmail (${account}). Check the network.`);
    }
    const body: unknown = await response.json().catch(() => undefined);
    if (!response.ok) {
      const status = z.object({ error: z.object({ status: z.string() }) }).safeParse(body);
      throw new GmailApiError(`Gmail (${account}) returned ${response.status}${status.success ? ` ${status.data.error.status}` : ""}.`);
    }
    const parsed = schema.safeParse(body);
    if (!parsed.success) throw new GmailApiError(`Gmail (${account}) returned something unexpected.`);
    return parsed.data;
  }

  async profile(account: AccountId): Promise<string> {
    const known = this.profiles.get(account);
    if (known) return known;
    const { emailAddress } = await this.request(account, "GET", "/profile", ProfileSchema);
    this.profiles.set(account, emailAddress);
    return emailAddress;
  }

  async searchThreadIds(account: AccountId, query: string, maxResults: number): Promise<string[]> {
    const list = await this.request(account, "GET", "/threads", ThreadListSchema, { query: { q: query, maxResults } });
    return (list.threads ?? []).map((t) => t.id);
  }

  thread(account: AccountId, threadId: string, format: "full" | "metadata", headers: string[] = []): Promise<GmailThread> {
    return this.request(account, "GET", `/threads/${encodeURIComponent(threadId)}`, ThreadSchema, {
      query: { format, ...(format === "metadata" ? { metadataHeaders: headers } : {}) },
    });
  }

  send(account: AccountId, raw: string, threadId: string) {
    return this.request(account, "POST", "/messages/send", SentSchema, { body: { raw, threadId }, sends: true });
  }
}
