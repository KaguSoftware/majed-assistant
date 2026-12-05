/**
 * Who is calling the brain. Every request needs a bearer token that maps to
 * a Kagu OS admin; anything else is refused.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import type { Caller } from "@assistant/mcp-server";
import { z } from "zod";

export interface Authenticator {
  /** The caller for this bearer token, or undefined to refuse. */
  authenticate(token: string): Promise<Caller | undefined>;
}

const sha256 = (text: string): Buffer => createHash("sha256").update(text).digest();

/** A fixed token for callers on this Mac. Whoever holds it is Majed. */
export function localTokenAuthenticator(token: string, ownerUserId: string): Authenticator {
  const expected = sha256(token);
  return {
    async authenticate(candidate) {
      return timingSafeEqual(sha256(candidate), expected) ? { userId: ownerUserId, role: "owner" } : undefined;
    },
  };
}

const UserSchema = z.object({ id: z.uuid() });
const ProfilesSchema = z.array(z.object({ is_admin: z.boolean().nullable() }));

/**
 * Verifies a Kagu OS login token with Supabase, then reads the caller's own
 * profile row as that user to check the admin flag. No service role key.
 */
export function supabaseAuthenticator(options: {
  url: string;
  anonKey: string;
  ownerUserId: string;
  fetch?: typeof fetch;
  now?: () => number;
  cacheMs?: number;
}): Authenticator {
  const doFetch = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const cacheMs = options.cacheMs ?? 60_000;
  const cache = new Map<string, { caller: Caller; until: number }>();

  return {
    async authenticate(token) {
      const key = sha256(token).toString("hex");
      const hit = cache.get(key);
      if (hit && hit.until > now()) return hit.caller;
      cache.delete(key);

      const headers = { apikey: options.anonKey, authorization: `Bearer ${token}` };
      try {
        const userResponse = await doFetch(`${options.url}/auth/v1/user`, { headers });
        if (!userResponse.ok) return undefined;
        const user = UserSchema.safeParse(await userResponse.json());
        if (!user.success) return undefined;

        const profileResponse = await doFetch(
          `${options.url}/rest/v1/profiles?id=eq.${user.data.id}&select=is_admin`,
          { headers },
        );
        if (!profileResponse.ok) return undefined;
        const profiles = ProfilesSchema.safeParse(await profileResponse.json());
        if (!profiles.success || profiles.data[0]?.is_admin !== true) return undefined;

        const caller: Caller = {
          userId: user.data.id,
          role: user.data.id === options.ownerUserId ? "owner" : "admin",
        };
        cache.set(key, { caller, until: now() + cacheMs });
        return caller;
      } catch {
        // Supabase unreachable: refuse rather than guess.
        return undefined;
      }
    },
  };
}

/** Tries each authenticator in turn. */
export function anyOf(...authenticators: Authenticator[]): Authenticator {
  return {
    async authenticate(token) {
      for (const a of authenticators) {
        const caller = await a.authenticate(token);
        if (caller) return caller;
      }
      return undefined;
    },
  };
}

export function bearerToken(header: string | undefined): string | undefined {
  const match = /^Bearer\s+(\S+)$/i.exec(header ?? "");
  return match?.[1];
}
