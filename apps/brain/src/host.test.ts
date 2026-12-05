import { describe, expect, it } from "vitest";
import { KAGUOS_REFRESH_TOKEN, kaguosSession, NotSignedInError, type Secrets } from "./host.js";

function memorySecrets(initial: Record<string, string> = {}): Secrets & { values: Map<string, string> } {
  const values = new Map(Object.entries(initial));
  return {
    values,
    get: async (name) => values.get(name),
    set: async (name, value) => void values.set(name, value),
    delete: async (name) => void values.delete(name),
  };
}

/** A pretend Supabase auth: each refresh token works once and yields the next. */
function fakeAuth() {
  let valid = "refresh-1";
  let counter = 1;
  const requests: Array<{ url: string; apikey: string | null; body: unknown }> = [];
  const fetchFake: typeof fetch = async (input, init) => {
    const body = JSON.parse(String(init?.body)) as { refresh_token: string };
    requests.push({ url: String(input), apikey: new Headers(init?.headers).get("apikey"), body });
    if (body.refresh_token !== valid) return new Response("{}", { status: 400 });
    counter += 1;
    valid = `refresh-${counter}`;
    return Response.json({ access_token: `access-${counter}`, refresh_token: valid, expires_in: 3600 });
  };
  return { fetchFake, requests };
}

const supabase = { url: "https://kagu.supabase.test", anonKey: "anon-key" };

describe("kagu os session", () => {
  it("kagu os session: exchanges the saved refresh token and stores the new one", async () => {
    const secrets = memorySecrets({ [KAGUOS_REFRESH_TOKEN]: "refresh-1" });
    const { fetchFake, requests } = fakeAuth();
    const session = kaguosSession({ supabase, secrets, fetch: fetchFake });
    expect(await session.accessToken()).toBe("access-2");
    expect(secrets.values.get(KAGUOS_REFRESH_TOKEN)).toBe("refresh-2");
    expect(requests).toEqual([
      {
        url: "https://kagu.supabase.test/auth/v1/token?grant_type=refresh_token",
        apikey: "anon-key",
        body: { refresh_token: "refresh-1" },
      },
    ]);
  });

  it("kagu os session: reuses the access token until it is about to expire", async () => {
    let now = 0;
    const secrets = memorySecrets({ [KAGUOS_REFRESH_TOKEN]: "refresh-1" });
    const { fetchFake, requests } = fakeAuth();
    const session = kaguosSession({ supabase, secrets, fetch: fetchFake, now: () => now });
    await session.accessToken();
    now = 3_500_000;
    expect(await session.accessToken()).toBe("access-2");
    expect(requests).toHaveLength(1);
    now = 3_560_000;
    expect(await session.accessToken()).toBe("access-3");
    expect(requests).toHaveLength(2);
  });

  it("kagu os session: callers asking at the same time share one refresh, so the token is spent once", async () => {
    const secrets = memorySecrets({ [KAGUOS_REFRESH_TOKEN]: "refresh-1" });
    const { fetchFake, requests } = fakeAuth();
    const session = kaguosSession({ supabase, secrets, fetch: fetchFake });
    const tokens = await Promise.all([session.accessToken(), session.accessToken(), session.accessToken()]);
    expect(tokens).toEqual(["access-2", "access-2", "access-2"]);
    expect(requests).toHaveLength(1);
  });

  it("kagu os session: with no saved session it says to sign in", async () => {
    const session = kaguosSession({ supabase, secrets: memorySecrets(), fetch: fakeAuth().fetchFake });
    await expect(session.accessToken()).rejects.toBeInstanceOf(NotSignedInError);
    await expect(session.accessToken()).rejects.toThrow("No Kagu OS session in the Keychain. Sign in first.");
  });

  it("kagu os session: a refused refresh token says to sign in again and keeps the old value", async () => {
    const secrets = memorySecrets({ [KAGUOS_REFRESH_TOKEN]: "revoked" });
    const session = kaguosSession({ supabase, secrets, fetch: fakeAuth().fetchFake });
    await expect(session.accessToken()).rejects.toThrow("Kagu OS refused the saved session (400). Sign in again.");
    expect(secrets.values.get(KAGUOS_REFRESH_TOKEN)).toBe("revoked");
  });

  it("kagu os session: without Supabase settings it says what to set", async () => {
    const session = kaguosSession({ supabase: undefined, secrets: memorySecrets() });
    await expect(session.accessToken()).rejects.toThrow(/KAGUOS_SUPABASE_URL/);
  });
});
