import { z } from "zod";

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
  const tailnet = /^100\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(host);
  if (tailnet && Number(tailnet[1]) >= 64 && Number(tailnet[1]) <= 127) return undefined;
  return "LIVEKIT_URL must be this Mac (127.0.0.1) or a tailnet address (100.64.0.0/10 or *.ts.net)";
}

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
