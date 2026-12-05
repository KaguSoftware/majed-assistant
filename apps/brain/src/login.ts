/**
 * Signing the assistant in to Kagu OS as Majed, with his email and password.
 * The password is sent once to Supabase and never stored; only the refresh
 * token is kept, in the macOS Keychain.
 */
import { z } from "zod";
import { KAGUOS_REFRESH_TOKEN, type Secrets } from "./host.js";

const PasswordGrantResponse = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1),
  user: z.object({ id: z.uuid() }),
});

const AuthError = z.object({
  error_description: z.string().optional(),
  msg: z.string().optional(),
  message: z.string().optional(),
});

export class SignInError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SignInError";
  }
}

export interface SignInResult {
  userId: string;
}

/** Signs in with email and password and saves the session's refresh token in the Keychain. */
export async function signInWithPassword(options: {
  supabase: { url: string; anonKey: string };
  email: string;
  password: string;
  secrets: Secrets;
  fetch?: typeof fetch;
}): Promise<SignInResult> {
  const doFetch = options.fetch ?? fetch;
  let response: Response;
  try {
    response = await doFetch(`${options.supabase.url}/auth/v1/token?grant_type=password`, {
      method: "POST",
      headers: { apikey: options.supabase.anonKey, "content-type": "application/json" },
      body: JSON.stringify({ email: options.email.trim(), password: options.password }),
    });
  } catch {
    throw new SignInError(`Could not reach Kagu OS at ${options.supabase.url}. Check the network and KAGUOS_SUPABASE_URL.`);
  }

  const body: unknown = await response.json().catch(() => undefined);
  if (!response.ok) {
    const parsed = AuthError.safeParse(body);
    const reason = parsed.success ? (parsed.data.error_description ?? parsed.data.msg ?? parsed.data.message) : undefined;
    throw new SignInError(
      response.status === 400 || response.status === 401
        ? `Kagu OS refused the sign-in: ${reason ?? "wrong email or password"}.`
        : `Kagu OS returned ${response.status}${reason ? `: ${reason}` : ""}.`,
    );
  }

  const session = PasswordGrantResponse.safeParse(body);
  if (!session.success) throw new SignInError("Kagu OS sign-in returned an unexpected response.");
  await options.secrets.set(KAGUOS_REFRESH_TOKEN, session.data.refresh_token);
  return { userId: session.data.user.id };
}
