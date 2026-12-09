import { fakeHost } from "@assistant/mcp-server/testing";
import { describe, expect, it } from "vitest";
import { kaguosPushSender } from "./push.js";

const ENV = { KAGUOS_SUPABASE_URL: "https://kagu.example.supabase.co", KAGUOS_SUPABASE_ANON_KEY: "anon", ASSISTANT_OWNER_USER_ID: "me" };
const TOKEN = "ExponentPushToken[abc_123]";
type Call = { url: string; headers: Record<string, string>; body: unknown };

function host(rows: unknown, options: { expoOk?: boolean; tickets?: string[]; env?: Record<string, string> } = {}) {
  const calls: Call[] = [];
  const fetchFake = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, headers: Object.fromEntries(new Headers(init?.headers)), body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (url.includes("/rest/v1/push_tokens")) return Response.json(rows);
    if (options.expoOk === false) return new Response("no", { status: 500 });
    return Response.json({ data: (options.tickets ?? ["ok"]).map((status) => ({ status })) });
  }) as typeof fetch;
  return { calls, host: fakeHost({ envVars: options.env ?? ENV, fetch: fetchFake }) };
}

describe("kagu os push sender", () => {
  it("reads tokens with my own session and the anon key, never a service role key", async () => {
    const { host: h, calls } = host([{ token: TOKEN, user_id: "me" }]);
    await kaguosPushSender(h)?.send({ title: "WhatsApp", body: "The message you were waiting for came" });
    expect(calls[0]?.headers).toMatchObject({ authorization: "Bearer fake-kaguos-access-token", apikey: "anon" });
  });

  it("sends only to the signed-in user's device tokens, with the generic body", async () => {
    const { host: h, calls } = host([{ token: TOKEN, user_id: "me" }]);
    await kaguosPushSender(h)?.send({ title: "WhatsApp", body: "The message you were waiting for came", threadId: "t" });
    expect(calls[1]?.url).toBe("https://exp.host/--/api/v2/push/send");
    expect(calls[1]?.body).toEqual([expect.objectContaining({ to: TOKEN, title: "WhatsApp", body: "The message you were waiting for came", threadId: "t" })]);
  });

  it("asks Kagu OS only for Majed's own tokens, and never pushes to another admin's device when Majed has none", async () => {
    const { host: h, calls } = host([{ token: "ExponentPushToken[parsaPhone]", user_id: "parsa" }]);
    await expect(kaguosPushSender(h)?.send({ title: "t", body: "b" })).rejects.toThrow();
    expect(calls[0]?.url).toContain("user_id=eq.me");
    expect(calls.some((c) => c.url.includes("exp.host"))).toBe(false);
  });

  it("does not push at all when the owner's user id is not set", async () => {
    const { host: h, calls } = host([{ token: TOKEN, user_id: "me" }], { env: { KAGUOS_SUPABASE_URL: ENV.KAGUOS_SUPABASE_URL, KAGUOS_SUPABASE_ANON_KEY: "anon" } });
    expect(kaguosPushSender(h)).toBeUndefined();
    expect(calls).toHaveLength(0);
  });

  it("refuses to push when tokens come back for someone other than Majed", async () => {
    const { host: h, calls } = host([{ token: TOKEN, user_id: "me" }, { token: "ExponentPushToken[zzz]", user_id: "coworker" }]);
    await expect(kaguosPushSender(h)?.send({ title: "t", body: "b" })).rejects.toThrow(/someone other than Majed/);
    expect(calls).toHaveLength(1);
  });

  it("fails clearly when no device has registered for push", async () => {
    const { host: h } = host([]);
    await expect(kaguosPushSender(h)?.send({ title: "t", body: "b" })).rejects.toThrow(/no device/);
  });

  it("fails when Expo errors, so the watcher retries", async () => {
    await expect(kaguosPushSender(host([{ token: TOKEN, user_id: "me" }], { expoOk: false }).host)?.send({ title: "t", body: "b" })).rejects.toThrow(/Expo push failed/);
    await expect(kaguosPushSender(host([{ token: TOKEN, user_id: "me" }], { tickets: ["error"] }).host)?.send({ title: "t", body: "b" })).rejects.toThrow(/accepted no push/);
  });

  it("rejects token rows that are not Expo tokens", async () => {
    const { host: h } = host([{ token: "https://evil.example", user_id: "me" }]);
    await expect(kaguosPushSender(h)?.send({ title: "t", body: "b" })).rejects.toThrow();
  });

  it("is off when Kagu OS settings are missing", () => {
    expect(kaguosPushSender(fakeHost())).toBeUndefined();
  });
});
