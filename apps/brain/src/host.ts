/** What the brain gives every tool package: env, Keychain, data dir, Kagu OS session. */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { HostServices, Logger } from "@assistant/mcp-server";
import { z } from "zod";

const run = promisify(execFile);
const KEYCHAIN_SERVICE = "majed-assistant";
const SECURITY = "/usr/bin/security";

export type Secrets = HostServices["secrets"];

/** The macOS Keychain, under the service name "majed-assistant". */
export const keychain: Secrets = {
  async get(name) {
    try {
      const { stdout } = await run(SECURITY, ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", name, "-w"]);
      return stdout.replace(/\n$/, "") || undefined;
    } catch {
      return undefined;
    }
  },
  async set(name, value) {
    // -U updates in place. The value is on the command line for an instant, on a single-user Mac.
    await run(SECURITY, ["add-generic-password", "-U", "-s", KEYCHAIN_SERVICE, "-a", name, "-w", value]);
  },
  async delete(name) {
    await run(SECURITY, ["delete-generic-password", "-s", KEYCHAIN_SERVICE, "-a", name]).catch(() => {});
  },
};

/** Local log lines on stderr. Callers pass names, counts and ids, never message text. */
export const consoleLog: Logger = {
  debug: (message, meta) => process.env["BRAIN_DEBUG"] && write("debug", message, meta),
  info: (message, meta) => write("info", message, meta),
  warn: (message, meta) => write("warn", message, meta),
  error: (message, meta) => write("error", message, meta),
};

function write(level: string, message: string, meta?: Record<string, unknown>): void {
  process.stderr.write(`${new Date().toISOString()} ${level} ${message}${meta ? ` ${JSON.stringify(meta)}` : ""}\n`);
}

const TokenResponse = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1),
  expires_in: z.number().positive(),
});

export const KAGUOS_REFRESH_TOKEN = "kaguos_refresh_token";

export class NotSignedInError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NotSignedInError";
  }
}

/**
 * Majed's Kagu OS session. The refresh token lives in the Keychain; each
 * refresh returns a new one, which replaces it. Everything that talks to
 * Kagu OS shares this one session so the single-use refresh token is never
 * spent twice.
 */
export function kaguosSession(options: {
  supabase: { url: string; anonKey: string } | undefined;
  secrets: Secrets;
  fetch?: typeof fetch;
  now?: () => number;
}): HostServices["kaguos"] {
  const doFetch = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  let cached: { token: string; expiresAt: number } | undefined;
  let refreshing: Promise<string> | undefined;

  async function refresh(): Promise<string> {
    if (!options.supabase) {
      throw new NotSignedInError("Kagu OS is not configured: set KAGUOS_SUPABASE_URL and KAGUOS_SUPABASE_ANON_KEY.");
    }
    const refreshToken = await options.secrets.get(KAGUOS_REFRESH_TOKEN);
    if (!refreshToken) throw new NotSignedInError("No Kagu OS session in the Keychain. Sign in first.");
    const response = await doFetch(`${options.supabase.url}/auth/v1/token?grant_type=refresh_token`, {
      method: "POST",
      headers: { apikey: options.supabase.anonKey, "content-type": "application/json" },
      body: JSON.stringify({ refresh_token: refreshToken }),
    });
    if (!response.ok) {
      throw new NotSignedInError(`Kagu OS refused the saved session (${response.status}). Sign in again.`);
    }
    const parsed = TokenResponse.safeParse(await response.json());
    if (!parsed.success) throw new Error("Kagu OS sign-in returned an unexpected response.");
    // Save the new refresh token before using the access token: the old one is now spent.
    await options.secrets.set(KAGUOS_REFRESH_TOKEN, parsed.data.refresh_token);
    cached = { token: parsed.data.access_token, expiresAt: now() + parsed.data.expires_in * 1000 };
    return cached.token;
  }

  return {
    async accessToken() {
      if (cached && cached.expiresAt - now() > 60_000) return cached.token;
      refreshing ??= refresh().finally(() => {
        refreshing = undefined;
      });
      return refreshing;
    },
  };
}

export function createHost(options: {
  env: Record<string, string | undefined>;
  dataDir: string;
  supabase: { url: string; anonKey: string } | undefined;
  secrets?: Secrets;
  log?: Logger;
}): HostServices {
  const secrets = options.secrets ?? keychain;
  return {
    env: (name) => options.env[name] || undefined,
    secrets,
    dataDir: options.dataDir,
    fetch: (...args) => fetch(...args),
    log: options.log ?? consoleLog,
    kaguos: kaguosSession({ supabase: options.supabase, secrets }),
    now: () => new Date(),
  };
}
