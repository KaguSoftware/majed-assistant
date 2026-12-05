import { describe, expect, it } from "vitest";
import { KAGUOS_REFRESH_TOKEN, type Secrets } from "./host.js";
import { signInWithPassword } from "./login.js";

const USER_ID = "11111111-1111-4111-8111-111111111111";
const supabase = { url: "https://kagu.supabase.test", anonKey: "anon-key" };

function memorySecrets(): Secrets & { values: Map<string, string> } {
  const values = new Map<string, string>();
  return {
    values,
    get: async (name) => values.get(name),
    set: async (name, value) => void values.set(name, value),
    delete: async (name) => void values.delete(name),
  };
}

function fakeAuth(status: number, body: unknown) {
  const requests: Array<{ url: string; apikey: string | null; body: unknown }> = [];
  const fetchFake: typeof fetch = async (input, init) => {
    requests.push({ url: String(input), apikey: new Headers(init?.headers).get("apikey"), body: JSON.parse(String(init?.body)) });
    return Response.json(body, { status });
  };
  return { fetchFake, requests };
}

describe("login", () => {
  it("login: signs in with email and password and keeps only the refresh token, in the Keychain", async () => {
    const secrets = memorySecrets();
    const { fetchFake, requests } = fakeAuth(200, {
      access_token: "access-1",
      refresh_token: "refresh-1",
      expires_in: 3600,
      user: { id: USER_ID, email: "majed@example.com" },
    });
    const result = await signInWithPassword({
      supabase,
      email: "  majed@example.com ",
      password: "hunter2-hunter2",
      secrets,
      fetch: fetchFake,
    });
    expect(result).toEqual({ userId: USER_ID });
    expect([...secrets.values]).toEqual([[KAGUOS_REFRESH_TOKEN, "refresh-1"]]);
    expect(requests).toEqual([
      {
        url: "https://kagu.supabase.test/auth/v1/token?grant_type=password",
        apikey: "anon-key",
        body: { email: "majed@example.com", password: "hunter2-hunter2" },
      },
    ]);
  });

  it("login: a wrong password is a clear error and nothing is saved", async () => {
    const secrets = memorySecrets();
    const { fetchFake } = fakeAuth(400, { error: "invalid_grant", error_description: "Invalid login credentials" });
    await expect(
      signInWithPassword({ supabase, email: "majed@example.com", password: "wrong", secrets, fetch: fetchFake }),
    ).rejects.toThrow("Kagu OS refused the sign-in: Invalid login credentials.");
    expect(secrets.values.size).toBe(0);
  });

  it("login: an unreachable Supabase says so", async () => {
    const down: typeof fetch = async () => {
      throw new TypeError("fetch failed");
    };
    await expect(
      signInWithPassword({ supabase, email: "a@b.c", password: "x", secrets: memorySecrets(), fetch: down }),
    ).rejects.toThrow("Could not reach Kagu OS at https://kagu.supabase.test.");
  });

  it("login: an unexpected response shape is refused and nothing is saved", async () => {
    const secrets = memorySecrets();
    const { fetchFake } = fakeAuth(200, { access_token: "a", refresh_token: "r", user: { id: "not-a-uuid" } });
    await expect(
      signInWithPassword({ supabase, email: "a@b.c", password: "x", secrets, fetch: fetchFake }),
    ).rejects.toThrow("unexpected response");
    expect(secrets.values.size).toBe(0);
  });

  it("login: the error never repeats the password", async () => {
    const { fetchFake } = fakeAuth(500, { message: "internal" });
    const error: unknown = await signInWithPassword({
      supabase,
      email: "a@b.c",
      password: "very-secret-password",
      secrets: memorySecrets(),
      fetch: fetchFake,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("Kagu OS returned 500: internal.");
    expect((error as Error).message).not.toContain("very-secret-password");
  });
});
