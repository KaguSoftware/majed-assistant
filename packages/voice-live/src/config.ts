import { liveKitUrlProblem, resolveLiveKeys } from "@assistant/voice";
import { z } from "zod";

/** The rule lives in @assistant/voice, shared with the brain's phone token route. */
export { liveKitUrlProblem };

const EnvSchema = z.object({
  BRAIN_LOCAL_TOKEN: z.string().min(1, "BRAIN_LOCAL_TOKEN is not set"),
  BRAIN_PORT: z.coerce.number().int().min(1).max(65535).default(8787),
  LIVEKIT_URL: z
    .string()
    .default("ws://127.0.0.1:7880")
    .superRefine((value, ctx) => {
      const problem = liveKitUrlProblem(value);
      if (problem) ctx.addIssue({ code: "custom", message: problem });
    }),
  LIVEKIT_API_KEY: z.string().min(1).default("devkey"),
  LIVEKIT_API_SECRET: z.string().min(1).default("secret"),
});

export interface LiveConfig {
  brainUrl: string;
  brainToken: string;
  liveKitUrl: string;
  liveKitKey: string;
  liveKitSecret: string;
}

export function loadLiveConfig(env: Record<string, string | undefined>): LiveConfig {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) throw new Error(`voice-live settings: ${z.prettifyError(parsed.error)}`);
  const e = parsed.data;
  return {
    brainUrl: `http://127.0.0.1:${e.BRAIN_PORT}`,
    brainToken: e.BRAIN_LOCAL_TOKEN,
    liveKitUrl: e.LIVEKIT_URL,
    liveKitKey: e.LIVEKIT_API_KEY,
    liveKitSecret: e.LIVEKIT_API_SECRET,
  };
}

/**
 * The settings with the LiveKit key pair resolved by name: LIVEKIT_API_KEY and LIVEKIT_API_SECRET from
 * .env.local, else the Keychain (service "majed-assistant"), else LiveKit's dev pair, which the LiveKit
 * launcher accepts on 127.0.0.1 only. The worker and the page server must use the same pair as the server.
 */
export async function loadLiveConfigWithKeys(env: Record<string, string | undefined>, secret: (name: string) => Promise<string | undefined>): Promise<LiveConfig> {
  const keys = await resolveLiveKeys((name) => env[name], secret);
  return loadLiveConfig({ ...env, LIVEKIT_API_KEY: keys.key, LIVEKIT_API_SECRET: keys.secret });
}
