/**
 * Microsoft sign-in for the BAU account: the device-code flow (no browser
 * redirect and no client secret, so the app is a public client), token
 * refresh, and the Keychain entries. Every response is checked with zod.
 */
import type { HostServices } from "@assistant/mcp-server";
import { z } from "zod";
import { CLIENT_ID_ENV, GRANTED_SCOPES_SECRET, REFRESH_TOKEN_SECRET, TENANT_ID_ENV } from "./config.js";

export class TeamsAuthError extends Error {
  constructor(
    message: string,
    /** The AADSTS code Microsoft gave, for example "AADSTS90094". */
    readonly code?: string,
    /** True when signing in again is the only fix. */
    readonly needsSignIn = false,
    /** True when Microsoft says an admin has to approve the app or a permission. */
    readonly needsAdmin = false,
  ) {
    super(message);
    this.name = "TeamsAuthError";
  }
}

const ADMIN_CODES = new Set(["AADSTS65001", "AADSTS90094", "AADSTS90095", "AADSTS650056", "AADSTS500011", "AADSTS65002", "AADSTS900941"]);

export const authority = (tenant: string): string => `https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0`;

const ErrorBody = z.object({ error: z.string(), error_description: z.string().optional() });

function aadsts(text: string | undefined): string | undefined {
  return /AADSTS\d+/.exec(text ?? "")?.[0];
}

async function post(doFetch: typeof fetch, url: string, params: Record<string, string>) {
  let response: Response;
  try {
    response = await doFetch(url, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(params),
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    throw new TeamsAuthError("Could not reach Microsoft to sign in. Check the network.");
  }
  const body: unknown = await response.json().catch(() => undefined);
  return { ok: response.ok, status: response.status, body };
}

function failure(status: number, body: unknown): TeamsAuthError {
  const parsed = ErrorBody.safeParse(body);
  const code = parsed.success ? aadsts(parsed.data.error_description) : undefined;
  const error = parsed.success ? parsed.data.error : "unknown";
  const admin = (code !== undefined && ADMIN_CODES.has(code)) || error === "consent_required";
  const needsSignIn = error === "invalid_grant" || error === "interaction_required";
  const label = code ?? `${status} ${error}`;
  if (admin) return new TeamsAuthError(`Microsoft needs a BAU admin to approve this app or permission (${label}).`, code, false, true);
  if (needsSignIn) return new TeamsAuthError(`Microsoft no longer accepts the saved Teams sign-in (${label}).`, code, true);
  return new TeamsAuthError(`Microsoft sign-in failed (${label}).`, code);
}

/** Scope names as Graph returns them: without the resource prefix. */
export const normalizeScope = (scope: string): string => scope.replace(/^https:\/\/graph\.microsoft\.com\//i, "");

const DeviceCodeSchema = z.object({
  device_code: z.string().min(1),
  user_code: z.string().min(1),
  verification_uri: z.string().min(1),
  expires_in: z.number().positive(),
  interval: z.number().positive().default(5),
});

export interface DeviceCode {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  expiresIn: number;
  interval: number;
}

export interface AppRegistration {
  clientId: string;
  tenantId: string;
}

export function registrationFrom(env: (name: string) => string | undefined): AppRegistration | undefined {
  const clientId = env(CLIENT_ID_ENV);
  const tenantId = env(TENANT_ID_ENV);
  return clientId && tenantId ? { clientId, tenantId } : undefined;
}

export async function startDeviceCode(options: { fetch: typeof fetch; app: AppRegistration; scopes: readonly string[] }): Promise<DeviceCode> {
  const { ok, status, body } = await post(options.fetch, `${authority(options.app.tenantId)}/devicecode`, {
    client_id: options.app.clientId,
    scope: options.scopes.join(" "),
  });
  if (!ok) throw failure(status, body);
  const parsed = DeviceCodeSchema.safeParse(body);
  if (!parsed.success) throw new TeamsAuthError("Microsoft returned an unexpected sign-in response.");
  return {
    deviceCode: parsed.data.device_code,
    userCode: parsed.data.user_code,
    verificationUri: parsed.data.verification_uri,
    expiresIn: parsed.data.expires_in,
    interval: parsed.data.interval,
  };
}

const TokenSchema = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().positive(),
  refresh_token: z.string().min(1).optional(),
  scope: z.string().default(""),
});

export interface Tokens {
  accessToken: string;
  expiresIn: number;
  refreshToken?: string;
  scopes: string[];
}

function toTokens(body: unknown): Tokens {
  const parsed = TokenSchema.safeParse(body);
  if (!parsed.success) throw new TeamsAuthError("Microsoft returned an unexpected token response.");
  return {
    accessToken: parsed.data.access_token,
    expiresIn: parsed.data.expires_in,
    ...(parsed.data.refresh_token ? { refreshToken: parsed.data.refresh_token } : {}),
    scopes: parsed.data.scope.split(/\s+/).filter(Boolean).map(normalizeScope),
  };
}

/** Waits for the person to finish the browser step. Throws a TeamsAuthError with the AADSTS code if Microsoft refuses. */
export async function pollDeviceCode(options: {
  fetch: typeof fetch;
  app: AppRegistration;
  code: DeviceCode;
  sleep(ms: number): Promise<void>;
  now(): number;
}): Promise<Tokens & { refreshToken: string }> {
  const deadline = options.now() + options.code.expiresIn * 1000;
  let interval = options.code.interval;
  while (options.now() < deadline) {
    await options.sleep(interval * 1000);
    const { ok, status, body } = await post(options.fetch, `${authority(options.app.tenantId)}/token`, {
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      client_id: options.app.clientId,
      device_code: options.code.deviceCode,
    });
    if (ok) {
      const tokens = toTokens(body);
      if (!tokens.refreshToken) throw new TeamsAuthError("Microsoft did not return a refresh token (offline_access was not granted).");
      return { ...tokens, refreshToken: tokens.refreshToken };
    }
    const parsed = ErrorBody.safeParse(body);
    if (parsed.success && parsed.data.error === "authorization_pending") continue;
    if (parsed.success && parsed.data.error === "slow_down") {
      interval += 5;
      continue;
    }
    throw failure(status, body);
  }
  throw new TeamsAuthError("The sign-in code expired before it was used. Run the command again.");
}

export async function refreshTokens(options: { fetch: typeof fetch; app: AppRegistration; refreshToken: string }): Promise<Tokens> {
  const { ok, status, body } = await post(options.fetch, `${authority(options.app.tenantId)}/token`, {
    grant_type: "refresh_token",
    client_id: options.app.clientId,
    refresh_token: options.refreshToken,
  });
  if (!ok) throw failure(status, body);
  return toTokens(body);
}

export interface Session {
  token: string;
  scopes: ReadonlySet<string>;
}

/** One cached Graph session, refreshed from the Keychain refresh token. */
export class TeamsAuth {
  private cached: { session: Session; expiresAt: number } | undefined;

  constructor(private readonly host: Pick<HostServices, "fetch" | "secrets" | "env" | "now">) {}

  async session(force = false): Promise<Session> {
    if (!force && this.cached && this.cached.expiresAt - this.host.now().getTime() > 60_000) return this.cached.session;
    const app = registrationFrom(this.host.env);
    if (!app) throw new TeamsAuthError(`Teams is not set up: set ${CLIENT_ID_ENV} and ${TENANT_ID_ENV} in .env.local.`);
    const refreshToken = await this.host.secrets.get(REFRESH_TOKEN_SECRET);
    if (!refreshToken) throw new TeamsAuthError("Teams is not signed in.", undefined, true);
    const fresh = await refreshTokens({ fetch: this.host.fetch, app, refreshToken });
    // Microsoft rotates refresh tokens; keep the newest.
    if (fresh.refreshToken) await this.host.secrets.set(REFRESH_TOKEN_SECRET, fresh.refreshToken);
    if (fresh.scopes.length) await this.host.secrets.set(GRANTED_SCOPES_SECRET, fresh.scopes.join(" "));
    const session = { token: fresh.accessToken, scopes: new Set(fresh.scopes.map((s) => s.toLowerCase())) };
    this.cached = { session, expiresAt: this.host.now().getTime() + fresh.expiresIn * 1000 };
    return session;
  }

  async hasScope(scope: string): Promise<boolean> {
    return (await this.session()).scopes.has(scope.toLowerCase());
  }
}
