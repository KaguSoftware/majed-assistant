import { describe, expect, it } from "vitest";
import { fakeGoogle } from "./fake-gmail.js";
import { signIn } from "./login.js";
import { buildAuthUrl, createPkce, exchangeCode, GmailAuthError, refreshAccessToken, SCOPES } from "./oauth.js";

const client = { id: "client-id", secret: "client-secret" };

describe("google oauth: sign-in URL and tokens", () => {
  it("buildAuthUrl: asks for offline read and send access with PKCE, and nothing broader", () => {
    const { challenge } = createPkce();
    const url = new URL(buildAuthUrl({ client, redirectUri: "http://127.0.0.1:5000/callback", state: "s1", challenge }));
    expect(url.searchParams.get("scope")?.split(" ")).toEqual([...SCOPES]);
    expect(SCOPES.join(" ")).not.toMatch(/mail\.google\.com|gmail\.modify|gmail\.compose/);
    expect(url.searchParams.get("access_type")).toBe("offline");
    expect(url.searchParams.get("prompt")).toBe("consent");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("code_challenge")).toBe(challenge);
    expect(url.searchParams.get("state")).toBe("s1");
  });

  it("refreshAccessToken: an expired grant says to sign in again", async () => {
    const google = fakeGoogle({});
    await expect(refreshAccessToken({ fetch: google.fetch, client, refreshToken: "stale" })).rejects.toMatchObject({ needsSignIn: true });
  });

  it("exchangeCode: no refresh token in the answer is an error that says how to fix it", async () => {
    const fetchFake: typeof fetch = async () => new Response(JSON.stringify({ access_token: "a", expires_in: 3600 }), { status: 200 });
    await expect(exchangeCode({ fetch: fetchFake, client, code: "c", verifier: "v", redirectUri: "http://127.0.0.1:1/callback" })).rejects.toThrow(
      /refresh token/,
    );
  });
});

describe("google oauth: the loopback sign-in", () => {
  const tokenFetch = (calls: URLSearchParams[]): typeof fetch => async (input, init) => {
    const url = input.toString();
    if (url.includes("oauth2.googleapis.com")) {
      calls.push(new URLSearchParams(String(init?.body)));
      return new Response(JSON.stringify({ access_token: "access", expires_in: 3600, refresh_token: "refresh-new" }), { status: 200 });
    }
    return new Response(JSON.stringify({ emailAddress: "majed@personal.example" }), { status: 200 });
  };

  it("signIn: a matching state completes the sign-in and returns the token and address", async () => {
    const exchanges: URLSearchParams[] = [];
    const result = await signIn({
      client,
      fetch: tokenFetch(exchanges),
      openUrl: async (authUrl) => {
        const u = new URL(authUrl);
        const redirect = new URL(u.searchParams.get("redirect_uri") ?? "");
        redirect.searchParams.set("code", "the-code");
        redirect.searchParams.set("state", u.searchParams.get("state") ?? "");
        await fetch(redirect);
      },
    });
    expect(result).toEqual({ refreshToken: "refresh-new", email: "majed@personal.example" });
    expect(exchanges[0]?.get("code")).toBe("the-code");
    expect(exchanges[0]?.get("code_verifier")).toBeTruthy();
  });

  it("signIn: a callback with the wrong state is refused and no code is exchanged", async () => {
    const exchanges: URLSearchParams[] = [];
    const attempt = signIn({
      client,
      fetch: tokenFetch(exchanges),
      openUrl: async (authUrl) => {
        const redirect = new URL(new URL(authUrl).searchParams.get("redirect_uri") ?? "");
        redirect.searchParams.set("code", "attacker-code");
        redirect.searchParams.set("state", "forged");
        await fetch(redirect);
      },
    });
    await expect(attempt).rejects.toBeInstanceOf(GmailAuthError);
    expect(exchanges).toEqual([]);
  });
});
