import { describe, expect, it } from "vitest";
import { anyOf, bearerToken, localTokenAuthenticator, supabaseAuthenticator } from "./auth.js";
import { buildAuthenticator } from "./compose.js";
import { loadConfig } from "./config.js";

const OWNER_ID = "11111111-1111-4111-8111-111111111111";
const ADMIN_ID = "22222222-2222-4222-8222-222222222222";
const TOKEN = "a".repeat(40);

/** A pretend Supabase: maps login tokens to users and users to their admin flag. */
function fakeSupabase(users: Record<string, { id: string; isAdmin: boolean | null }>) {
  const calls: Array<{ url: string; authorization: string | null; apikey: string | null }> = [];
  const fetchFake: typeof fetch = async (input, init) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    calls.push({ url, authorization: headers.get("authorization"), apikey: headers.get("apikey") });
    const user = users[(headers.get("authorization") ?? "").replace("Bearer ", "")];
    if (!user) return new Response(JSON.stringify({ msg: "invalid JWT" }), { status: 401 });
    if (url.endsWith("/auth/v1/user")) return Response.json({ id: user.id, email: "x@example.com" });
    if (url.includes("/rest/v1/profiles")) return Response.json([{ is_admin: user.isAdmin }]);
    return new Response("not found", { status: 404 });
  };
  return { fetchFake, calls };
}

const supabase = (fetchFake: typeof fetch, now?: () => number) =>
  supabaseAuthenticator({
    url: "https://kagu.supabase.test",
    anonKey: "anon-key",
    ownerUserId: OWNER_ID,
    fetch: fetchFake,
    ...(now ? { now } : {}),
  });

describe("auth", () => {
  it("local token: the right token is Majed, anything else is refused", async () => {
    const auth = localTokenAuthenticator(TOKEN, OWNER_ID);
    expect(await auth.authenticate(TOKEN)).toEqual({ userId: OWNER_ID, role: "owner" });
    expect(await auth.authenticate(`${TOKEN}x`)).toBeUndefined();
    expect(await auth.authenticate("")).toBeUndefined();
  });

  it("kagu os login: Majed's token makes him the owner", async () => {
    const { fetchFake } = fakeSupabase({ "majed-jwt": { id: OWNER_ID, isAdmin: true } });
    expect(await supabase(fetchFake).authenticate("majed-jwt")).toEqual({ userId: OWNER_ID, role: "owner" });
  });

  it("kagu os login: another admin is let in as admin, not owner", async () => {
    const { fetchFake } = fakeSupabase({ "parsa-jwt": { id: ADMIN_ID, isAdmin: true } });
    expect(await supabase(fetchFake).authenticate("parsa-jwt")).toEqual({ userId: ADMIN_ID, role: "admin" });
  });

  it("kagu os login: a signed-in user who is not an admin is refused", async () => {
    const { fetchFake } = fakeSupabase({
      "member-jwt": { id: ADMIN_ID, isAdmin: false },
      "unset-jwt": { id: ADMIN_ID, isAdmin: null },
    });
    expect(await supabase(fetchFake).authenticate("member-jwt")).toBeUndefined();
    expect(await supabase(fetchFake).authenticate("unset-jwt")).toBeUndefined();
  });

  it("kagu os login: an invalid or expired token is refused", async () => {
    const { fetchFake } = fakeSupabase({});
    expect(await supabase(fetchFake).authenticate("expired-jwt")).toBeUndefined();
  });

  it("kagu os login: a user with no profile row is refused", async () => {
    const fetchFake: typeof fetch = async (input) =>
      String(input).endsWith("/auth/v1/user") ? Response.json({ id: ADMIN_ID }) : Response.json([]);
    expect(await supabase(fetchFake).authenticate("jwt")).toBeUndefined();
  });

  it("kagu os login: when Supabase is unreachable the caller is refused, not waved through", async () => {
    const down: typeof fetch = async () => {
      throw new TypeError("fetch failed");
    };
    expect(await supabase(down).authenticate("majed-jwt")).toBeUndefined();
  });

  it("kagu os login: checks the admin flag as the caller, with the anon key and never a service key", async () => {
    const { fetchFake, calls } = fakeSupabase({ "majed-jwt": { id: OWNER_ID, isAdmin: true } });
    await supabase(fetchFake).authenticate("majed-jwt");
    expect(calls).toEqual([
      { url: "https://kagu.supabase.test/auth/v1/user", authorization: "Bearer majed-jwt", apikey: "anon-key" },
      {
        url: `https://kagu.supabase.test/rest/v1/profiles?id=eq.${OWNER_ID}&select=is_admin`,
        authorization: "Bearer majed-jwt",
        apikey: "anon-key",
      },
    ]);
  });

  it("kagu os login: remembers a good token for a minute, then checks again", async () => {
    let now = 0;
    const { fetchFake, calls } = fakeSupabase({ "majed-jwt": { id: OWNER_ID, isAdmin: true } });
    const auth = supabase(fetchFake, () => now);
    await auth.authenticate("majed-jwt");
    await auth.authenticate("majed-jwt");
    expect(calls).toHaveLength(2);
    now = 61_000;
    await auth.authenticate("majed-jwt");
    expect(calls).toHaveLength(4);
  });

  it("anyOf: accepts a caller from any configured way to sign in", async () => {
    const { fetchFake } = fakeSupabase({ "parsa-jwt": { id: ADMIN_ID, isAdmin: true } });
    const auth = anyOf(localTokenAuthenticator(TOKEN, OWNER_ID), supabase(fetchFake));
    expect((await auth.authenticate(TOKEN))?.role).toBe("owner");
    expect((await auth.authenticate("parsa-jwt"))?.role).toBe("admin");
    expect(await auth.authenticate("nope")).toBeUndefined();
  });

  it("bearerToken: reads the token from an Authorization header", () => {
    expect(bearerToken("Bearer abc.def")).toBe("abc.def");
    expect(bearerToken("bearer abc")).toBe("abc");
    expect(bearerToken("Basic abc")).toBeUndefined();
    expect(bearerToken("Bearer ")).toBeUndefined();
    expect(bearerToken(undefined)).toBeUndefined();
  });
});

describe("safety: the brain does not start without knowing who may call it", () => {
  it("start-up: refuses to start with no owner user id", () => {
    expect(() => buildAuthenticator(loadConfig({ BRAIN_LOCAL_TOKEN: TOKEN }))).toThrow(/ASSISTANT_OWNER_USER_ID is not set/);
  });

  it("start-up: refuses to start with no way to sign in", () => {
    expect(() => buildAuthenticator(loadConfig({ ASSISTANT_OWNER_USER_ID: OWNER_ID }))).toThrow(/No way to sign in/);
  });

  it("start-up: starts with a local token and an owner", async () => {
    const auth = buildAuthenticator(loadConfig({ ASSISTANT_OWNER_USER_ID: OWNER_ID, BRAIN_LOCAL_TOKEN: TOKEN }));
    expect(await auth.authenticate(TOKEN)).toEqual({ userId: OWNER_ID, role: "owner" });
  });
});
