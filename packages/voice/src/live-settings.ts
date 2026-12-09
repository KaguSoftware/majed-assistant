/**
 * Where live voice's LiveKit server can be reached, its key pair, and room
 * tokens. Shared by the brain's phone token route, `pnpm run doctor`, and the
 * voice-live processes (the LiveKit launcher, the worker and the page server),
 * so every one of them applies the same rules.
 */
import { createHmac, randomUUID } from "node:crypto";
import { z } from "zod";
import type { Run } from "./run.js";

/** LiveKit's well-known dev key pair. Fine on 127.0.0.1 only: anyone can mint tokens with it. */
export const DEV_KEY = "devkey";
export const DEV_SECRET = "secret";
/** Who every room token is for. Live voice answers through the brain as Majed. */
export const LIVE_IDENTITY = "majed";
export const ROOM_TOKEN_TTL_S = 15 * 60;
export const MIN_SECRET_LENGTH = 32;

const LOOPBACK = "127.0.0.1";

/** 100.64.0.0/10, the range Tailscale gives each device. */
export function isTailnetIp(host: string): boolean {
  const m = /^100\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  return !!m && Number(m[1]) >= 64 && Number(m[1]) <= 127 && Number(m[2]) <= 255 && Number(m[3]) <= 255;
}

/**
 * Where the LiveKit room lives. It must be on this Mac or the tailnet: a LiveKit
 * Cloud URL would send my voice there, and agents-js uploads traces and session
 * reports to LiveKit Cloud whenever the server URL is one of theirs.
 */
export function liveKitUrlProblem(raw: string): string | undefined {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "LIVEKIT_URL is not a URL";
  }
  if (url.protocol !== "ws:" && url.protocol !== "wss:" && url.protocol !== "http:" && url.protocol !== "https:") {
    return "LIVEKIT_URL must be ws://, wss://, http:// or https://";
  }
  const host = url.hostname.toLowerCase();
  if (host.endsWith(".livekit.cloud") || host.endsWith(".livekit.run")) return "LIVEKIT_URL points at LiveKit Cloud; live voice stays on this Mac";
  if (host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1") return undefined;
  if (host.endsWith(".ts.net")) return undefined;
  if (isTailnetIp(host)) return undefined;
  return "LIVEKIT_URL must be this Mac (127.0.0.1) or a tailnet address (100.64.0.0/10 or *.ts.net)";
}

const NetworkSchema = z.object({
  /**
   * The address LiveKit listens on besides 127.0.0.1. Only this Mac's tailnet address may be added: never
   * 0.0.0.0 or a Wi-Fi address, which would let anyone on the same network reach the server.
   */
  LIVEKIT_BIND: z
    .string()
    .trim()
    .default(LOOPBACK)
    .refine((v) => v === LOOPBACK || isTailnetIp(v), "LIVEKIT_BIND must be 127.0.0.1 or this Mac's tailnet address (100.64.0.0/10); never 0.0.0.0 or a Wi-Fi address"),
  /** What the phone connects to, e.g. wss://<mac>.<tailnet>.ts.net:7443 from `tailscale serve`. Tailnet only. */
  LIVE_PUBLIC_URL: z
    .string()
    .trim()
    .optional()
    .superRefine((v, ctx) => {
      if (v === undefined) return;
      const problem = liveKitUrlProblem(v);
      if (problem) ctx.addIssue({ code: "custom", message: problem.replace("LIVEKIT_URL", "LIVE_PUBLIC_URL") });
      else if (!/^wss?:\/\//.test(v)) ctx.addIssue({ code: "custom", message: "LIVE_PUBLIC_URL must start with wss:// (or ws://)" });
      else if (/^wss?:\/\/(127\.0\.0\.1|localhost)/.test(v)) ctx.addIssue({ code: "custom", message: "LIVE_PUBLIC_URL is what the phone connects to, so it must be a tailnet address" });
    }),
});

export type LiveNetwork = { ok: true; bind: string; local: boolean; publicUrl: string | undefined } | { ok: false; problem: string };

/** Reads LIVEKIT_BIND and LIVE_PUBLIC_URL by name. Empty means unset. */
export function liveNetworkSettings(env: Record<string, string | undefined> | ((name: string) => string | undefined)): LiveNetwork {
  const get = typeof env === "function" ? env : (name: string) => env[name];
  const value = (name: string) => get(name)?.trim() || undefined;
  const parsed = NetworkSchema.safeParse({ LIVEKIT_BIND: value("LIVEKIT_BIND"), LIVE_PUBLIC_URL: value("LIVE_PUBLIC_URL") });
  if (!parsed.success) return { ok: false, problem: parsed.error.issues.map((i) => i.message).join("; ") };
  return { ok: true, bind: parsed.data.LIVEKIT_BIND, local: parsed.data.LIVEKIT_BIND === LOOPBACK, publicUrl: parsed.data.LIVE_PUBLIC_URL };
}

export interface LiveKeys {
  key: string;
  secret: string;
}

/**
 * Why this key pair may not be used, or undefined. On 127.0.0.1 anything goes. Reachable from the tailnet,
 * the dev pair is refused (anyone who knows it, which is everyone, could mint a token) and so is a short secret.
 */
export function liveKeyProblem(bind: string, keys: LiveKeys): string | undefined {
  if (bind === LOOPBACK) return undefined;
  if (keys.key === DEV_KEY || keys.secret === DEV_SECRET) {
    return `LiveKit's dev key pair is public, and with LIVEKIT_BIND=${bind} the server is reachable from the tailnet; set LIVEKIT_API_KEY and LIVEKIT_API_SECRET in .env.local or the Keychain`;
  }
  if (keys.secret.length < MIN_SECRET_LENGTH) return `LIVEKIT_API_SECRET must be at least ${MIN_SECRET_LENGTH} characters when LIVEKIT_BIND is not 127.0.0.1`;
  return undefined;
}

/** The key pair, by name: LIVEKIT_API_KEY and LIVEKIT_API_SECRET from .env.local, else the Keychain, else the dev pair. */
export async function resolveLiveKeys(env: (name: string) => string | undefined, secret: (name: string) => Promise<string | undefined>): Promise<LiveKeys> {
  const read = async (name: string) => env(name)?.trim() || (await secret(name).catch(() => undefined))?.trim() || undefined;
  return { key: (await read("LIVEKIT_API_KEY")) ?? DEV_KEY, secret: (await read("LIVEKIT_API_SECRET")) ?? DEV_SECRET };
}

/** The brain's Keychain service ("majed-assistant"), with the name as the account, for processes outside the brain. */
export function keychainSecret(run: Run): (name: string) => Promise<string | undefined> {
  return async (name) => {
    try {
      return (await run("/usr/bin/security", ["find-generic-password", "-s", "majed-assistant", "-a", name, "-w"], { timeoutMs: 5_000 })).stdout.replace(/\n$/, "") || undefined;
    } catch {
      return undefined;
    }
  };
}

/**
 * A LiveKit room token: one room, identity "majed", 15 minutes, may publish audio and subscribe, may not send
 * data messages, create rooms or administer them. The Mac page and the phone route both use this, so their
 * limits cannot drift apart. HS256, as LiveKit expects.
 */
export function mintRoomToken(keys: LiveKeys, room: string, now: Date): { token: string; expiresAt: string } {
  const nbf = Math.floor(now.getTime() / 1000);
  const exp = nbf + ROOM_TOKEN_TTL_S;
  const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const body = `${b64({ alg: "HS256", typ: "JWT" })}.${b64({
    iss: keys.key,
    sub: LIVE_IDENTITY,
    nbf,
    exp,
    video: { room, roomJoin: true, canPublish: true, canSubscribe: true, canPublishData: false },
  })}`;
  const signature = createHmac("sha256", keys.secret).update(body).digest("base64url");
  return { token: `${body}.${signature}`, expiresAt: new Date(exp * 1000).toISOString() };
}

/** A new room's name. The worker joins every new room on the server. */
export const newRoomName = (): string => `live-${randomUUID()}`;
