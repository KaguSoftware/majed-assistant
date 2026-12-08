import type { Caller } from "@assistant/mcp-server";
import { describe, expect, it } from "vitest";
import {
  DEV_KEY,
  DEV_SECRET,
  LiveTokenResponseSchema,
  createLiveNetworkCheck,
  createLiveTokenRoute,
  liveKeyProblem,
  liveNetworkSettings,
  mintRoomToken,
  resolveLiveKeys,
} from "./index.js";

const OWNER: Caller = { userId: "11111111-1111-4111-8111-111111111111", role: "owner" };
const ADMIN: Caller = { userId: "22222222-2222-4222-8222-222222222222", role: "admin" };
const REAL_KEY = "APIabc123";
const REAL_SECRET = "s".repeat(48);
const PHONE_ENV = { LIVEKIT_BIND: "100.101.102.103", LIVE_PUBLIC_URL: "wss://macbook.tail1234.ts.net:7443", LIVEKIT_API_KEY: REAL_KEY, LIVEKIT_API_SECRET: REAL_SECRET };

const claims = (jwt: string) => JSON.parse(Buffer.from(jwt.split(".")[1]!, "base64url").toString("utf8"));
const up: typeof fetch = async () => new Response("ok");

function route(env: Record<string, string | undefined>, options: { secrets?: Record<string, string>; fetch?: typeof fetch } = {}) {
  return createLiveTokenRoute({
    env: (name) => env[name],
    secret: async (name) => options.secrets?.[name],
    fetch: options.fetch ?? up,
    now: () => new Date("2026-12-08T10:00:00Z"),
  });
}

const post = (body = "{}") => new Request("http://127.0.0.1:8787/v1/voice/live/token", { method: "POST", headers: { "content-type": "application/json" }, body });

describe("phone live voice, brain side", () => {
  it("settings: LiveKit stays on 127.0.0.1 unless LIVEKIT_BIND says otherwise", () => {
    expect(liveNetworkSettings({})).toEqual({ ok: true, bind: "127.0.0.1", local: true, publicUrl: undefined });
  });

  it("settings: only this Mac or a tailnet address can be the bind address, never every interface or Wi-Fi", () => {
    expect(liveNetworkSettings({ LIVEKIT_BIND: "100.101.102.103" })).toMatchObject({ ok: true, local: false });
    for (const bind of ["0.0.0.0", "192.168.1.20", "10.0.0.5", "100.200.1.1", "::", "localhost.evil.com"]) {
      expect(liveNetworkSettings({ LIVEKIT_BIND: bind })).toMatchObject({ ok: false });
    }
  });

  it("settings: the public URL must be a tailnet address, never LiveKit Cloud or the internet", () => {
    expect(liveNetworkSettings({ LIVE_PUBLIC_URL: "wss://macbook.tail1234.ts.net:7443" })).toMatchObject({ ok: true, publicUrl: "wss://macbook.tail1234.ts.net:7443" });
    for (const url of ["wss://x.livekit.cloud", "wss://example.com", "not a url"]) expect(liveNetworkSettings({ LIVE_PUBLIC_URL: url })).toMatchObject({ ok: false });
  });

  it("safety: with a non-local bind, LiveKit's public dev key pair or a short secret is refused, and the reason says why", () => {
    expect(liveKeyProblem("127.0.0.1", { key: DEV_KEY, secret: DEV_SECRET })).toBeUndefined();
    expect(liveKeyProblem("100.101.102.103", { key: DEV_KEY, secret: DEV_SECRET })).toMatch(/dev key pair is public.*tailnet/);
    expect(liveKeyProblem("100.101.102.103", { key: REAL_KEY, secret: "short" })).toMatch(/at least 32 characters/);
    expect(liveKeyProblem("100.101.102.103", { key: REAL_KEY, secret: REAL_SECRET })).toBeUndefined();
  });

  it("keys: read from .env.local by name first, then from the Keychain by the same name, then LiveKit's dev pair", async () => {
    expect(await resolveLiveKeys((n) => ({ LIVEKIT_API_KEY: "k", LIVEKIT_API_SECRET: "e" })[n], async () => "keychain")).toEqual({ key: "k", secret: "e" });
    expect(await resolveLiveKeys(() => undefined, async (n) => ({ LIVEKIT_API_KEY: "kk", LIVEKIT_API_SECRET: "ee" })[n])).toEqual({ key: "kk", secret: "ee" });
    expect(await resolveLiveKeys(() => undefined, async () => undefined)).toEqual({ key: DEV_KEY, secret: DEV_SECRET });
  });

  it("token route: the owner gets a room token and the tailnet URL to connect to", async () => {
    const response = await route(PHONE_ENV).handle(post(), OWNER);
    expect(response.status).toBe(200);
    const body = LiveTokenResponseSchema.parse(await response.json());
    expect(body.url).toBe("wss://macbook.tail1234.ts.net:7443");
    expect(body.room).toMatch(/^live-[0-9a-f-]{36}$/);
    expect(body.identity).toBe("majed");
    expect(body.expiresAt).toBe("2026-12-08T10:15:00.000Z");
  });

  it("safety: anyone but the owner gets no token, whatever VOICE_ACCESS says", async () => {
    const response = await route({ ...PHONE_ENV, VOICE_ACCESS: "admin" }).handle(post(), ADMIN);
    expect(response.status).toBe(403);
    expect(await response.text()).not.toMatch(/eyJ/);
  });

  it("safety: the phone token can do no more than the Mac one: one room, identity majed, 15 minutes, no data messages, no admin", async () => {
    const body = LiveTokenResponseSchema.parse(await (await route(PHONE_ENV).handle(post(), OWNER)).json());
    const grant = claims(body.token);
    expect(grant.iss).toBe(REAL_KEY);
    expect(grant.sub).toBe("majed");
    expect(grant.exp - grant.nbf).toBe(15 * 60);
    expect(grant.video).toEqual({ room: body.room, roomJoin: true, canPublish: true, canSubscribe: true, canPublishData: false });
    const mac = claims(mintRoomToken({ key: REAL_KEY, secret: REAL_SECRET }, "live-x", new Date("2026-12-08T10:00:00Z")).token);
    expect({ ...grant, video: { ...grant.video, room: "live-x" }, jti: undefined }).toEqual({ ...mac, jti: undefined });
  });

  it("token route: refused when the phone path is not set up: local bind, no public URL, or the dev key pair", async () => {
    for (const env of [{ ...PHONE_ENV, LIVEKIT_BIND: undefined }, { ...PHONE_ENV, LIVE_PUBLIC_URL: undefined }, { ...PHONE_ENV, LIVEKIT_API_KEY: undefined, LIVEKIT_API_SECRET: undefined }]) {
      const response = await route(env).handle(post(), OWNER);
      expect(response.status).toBe(503);
      expect(((await response.json()) as { error: { code: string } }).error.code).toBe("live_unavailable");
    }
  });

  it("token route: keys can come from the Keychain", async () => {
    const response = await route({ ...PHONE_ENV, LIVEKIT_API_KEY: undefined, LIVEKIT_API_SECRET: undefined }, { secrets: { LIVEKIT_API_KEY: REAL_KEY, LIVEKIT_API_SECRET: REAL_SECRET } }).handle(post(), OWNER);
    expect(response.status).toBe(200);
  });

  it("token route: 503 when the LiveKit server or the worker is down, so the phone does not join an empty room", async () => {
    const down: typeof fetch = async (input) => (String(input).includes("7891") ? new Response("no", { status: 503 }) : new Response("ok"));
    const response = await route(PHONE_ENV, { fetch: down }).handle(post(), OWNER);
    expect(response.status).toBe(503);
    expect(((await response.json()) as { error: { message: string } }).error.message).toMatch(/worker/);
  });

  it("token route: a body other than an empty object, or a large one, is refused", async () => {
    expect((await route(PHONE_ENV).handle(post('{"room":"mine"}'), OWNER)).status).toBe(400);
    expect((await route(PHONE_ENV).handle(post("x".repeat(2000)), OWNER)).status).toBe(400);
    expect((await route(PHONE_ENV).handle(post(""), OWNER)).status).toBe(200);
  });

  it("doctor: the network line is OK while LiveKit is on this Mac only", async () => {
    const check = createLiveNetworkCheck({ env: () => undefined, secret: async () => undefined, interfaces: () => ({}) });
    expect(await check.run()).toMatchObject({ status: "ok", detail: expect.stringMatching(/127\.0\.0\.1 only/) });
  });

  it("doctor: with a tailnet bind it fails on the dev key pair, a missing public URL, or Tailscale being down", async () => {
    type Interfaces = () => NodeJS.Dict<Array<{ address: string; family: "IPv4" | "IPv6" }>>;
    const tailscale: Interfaces = () => ({ utun4: [{ address: "100.101.102.103", family: "IPv4" }] });
    const check = (env: Record<string, string | undefined>, interfaces: Interfaces = tailscale) => createLiveNetworkCheck({ env: (n) => env[n], secret: async () => undefined, interfaces }).run();
    expect(await check({ ...PHONE_ENV, LIVEKIT_API_KEY: undefined, LIVEKIT_API_SECRET: undefined })).toMatchObject({ status: "fail", detail: expect.stringMatching(/dev key pair/) });
    expect(await check({ ...PHONE_ENV, LIVE_PUBLIC_URL: undefined })).toMatchObject({ status: "fail", detail: expect.stringMatching(/LIVE_PUBLIC_URL/) });
    expect(await check(PHONE_ENV, () => ({}))).toMatchObject({ status: "fail", detail: expect.stringMatching(/Tailscale/) });
    expect(await check(PHONE_ENV)).toMatchObject({ status: "ok", detail: expect.stringMatching(/tailnet/) });
  });
});
