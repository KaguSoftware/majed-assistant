/** Google OAuth for Gmail: the sign-in URL (PKCE), the code exchange and token refresh. */
import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { CLIENT_ID_ENV, CLIENT_SECRET_ENV } from "./accounts.js";

export const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
export const TOKEN_URL = "https://oauth2.googleapis.com/token";

/** Read mail, and send. Nothing that deletes, labels or edits. */
export const SCOPES = [
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/gmail.send",
] as const;

export class GmailAuthError extends Error {
  constructor(
    message: string,
    /** True when signing in again is the only fix. */
    readonly needsSignIn = false,
  ) {
    super(message);
    this.name = "GmailAuthError";
  }
}

export interface OAuthClient {
  id: string;
  secret: string;
}

export function oauthClientFrom(env: (name: string) => string | undefined): OAuthClient | undefined {
  const id = env(CLIENT_ID_ENV);
  const secret = env(CLIENT_SECRET_ENV);
  return id && secret ? { id, secret } : undefined;
}

const base64url = (bytes: Buffer): string => bytes.toString("base64url");

export function createPkce(): { verifier: string; challenge: string } {
  const verifier = base64url(randomBytes(48));
  return { verifier, challenge: base64url(createHash("sha256").update(verifier).digest()) };
}

export const newState = (): string => base64url(randomBytes(24));

export function buildAuthUrl(options: { client: OAuthClient; redirectUri: string; state: string; challenge: string }): string {
  const url = new URL(AUTH_URL);
  url.search = new URLSearchParams({
    client_id: options.client.id,
    redirect_uri: options.redirectUri,
    response_type: "code",
    scope: SCOPES.join(" "),
    access_type: "offline",
    prompt: "consent", // without this Google omits the refresh token on a repeat sign-in
    state: options.state,
    code_challenge: options.challenge,
    code_challenge_method: "S256",
  }).toString();
  return url.toString();
}

const TokenSchema = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().positive(),
  refresh_token: z.string().min(1).optional(),
});
const ErrorSchema = z.object({ error: z.string() });

async function postToken(doFetch: typeof fetch, params: Record<string, string>) {
  let response: Response;
  try {
    response = await doFetch(TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(params),
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    throw new GmailAuthError("Could not reach Google to sign in. Check the network.");
  }
  const body: unknown = await response.json().catch(() => undefined);
  if (!response.ok) {
    const code = ErrorSchema.safeParse(body);
    if (code.success && code.data.error === "invalid_grant") {
      throw new GmailAuthError("Google no longer accepts the saved sign-in.", true);
    }
    if (code.success && (code.data.error === "invalid_client" || code.data.error === "unauthorized_client")) {
      throw new GmailAuthError("Google rejected the OAuth client id or secret.");
    }
    throw new GmailAuthError(`Google sign-in failed (${response.status}${code.success ? ` ${code.data.error}` : ""}).`);
  }
  const token = TokenSchema.safeParse(body);
  if (!token.success) throw new GmailAuthError("Google sign-in returned an unexpected response.");
  return token.data;
}

export async function exchangeCode(options: {
  fetch: typeof fetch;
  client: OAuthClient;
  code: string;
  verifier: string;
  redirectUri: string;
}): Promise<{ accessToken: string; refreshToken: string }> {
  const token = await postToken(options.fetch, {
    grant_type: "authorization_code",
    code: options.code,
    code_verifier: options.verifier,
    redirect_uri: options.redirectUri,
    client_id: options.client.id,
    client_secret: options.client.secret,
  });
  if (!token.refresh_token) {
    throw new GmailAuthError(
      "Google did not return a refresh token. Remove the app at myaccount.google.com/permissions and sign in again.",
    );
  }
  return { accessToken: token.access_token, refreshToken: token.refresh_token };
}

export async function refreshAccessToken(options: {
  fetch: typeof fetch;
  client: OAuthClient;
  refreshToken: string;
}): Promise<{ accessToken: string; expiresIn: number }> {
  const token = await postToken(options.fetch, {
    grant_type: "refresh_token",
    refresh_token: options.refreshToken,
    client_id: options.client.id,
    client_secret: options.client.secret,
  });
  return { accessToken: token.access_token, expiresIn: token.expires_in };
}
