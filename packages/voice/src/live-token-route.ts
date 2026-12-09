import type { Caller, DoctorCheck, PackageRoute } from "@assistant/mcp-server";
import type { NetworkInterfaceInfo } from "node:os";
import { z } from "zod";
import { LIVE_SERVICES } from "./live-services.js";
import { readAtMost } from "./routes.js";
import { LIVE_IDENTITY, liveKeyProblem, liveNetworkSettings, mintRoomToken, newRoomName, resolveLiveKeys } from "./live-settings.js";

/** What the phone gets: where to connect, the room token, and when it stops working. */
export const LiveTokenResponseSchema = z.object({
  url: z.string(),
  token: z.string(),
  room: z.string().regex(/^live-[0-9a-f-]{36}$/),
  identity: z.literal(LIVE_IDENTITY),
  expiresAt: z.iso.datetime(),
});
export type LiveTokenResponse = z.infer<typeof LiveTokenResponseSchema>;

/** The body is an empty object, or nothing. There is nothing for the caller to choose. */
const LiveTokenRequestSchema = z.strictObject({});
/** The body is read up to this many bytes and refused with 413 past it, so a huge upload is never held in memory. */
const BODY_LIMIT = 2 * 1024;

export interface LiveTokenDeps {
  env: (name: string) => string | undefined;
  secret: (name: string) => Promise<string | undefined>;
  fetch: typeof fetch;
  now: () => Date;
}

const error = (status: number, code: string, message: string) => Response.json({ error: { code, message } }, { status });

/**
 * POST /v1/voice/live/token: a room token for the phone's live-talk button.
 * Owner only, whatever VOICE_ACCESS says: the worker answers through the brain
 * with the local token, which is Majed, so anyone else in the room would hear
 * his mail and messages. It works only once the phone path is set up (a tailnet
 * bind, a public tailnet URL and a real key pair) and the services are running.
 */
export function createLiveTokenRoute(deps: LiveTokenDeps): PackageRoute {
  return {
    method: "POST",
    path: "/v1/voice/live/token",
    async handle(request: Request, caller: Caller) {
      if (caller.role !== "owner") return error(403, "forbidden", "Live voice is limited to Majed.");
      const bytes = await readAtMost(request, BODY_LIMIT).catch(() => new Uint8Array());
      if (!bytes) return error(413, "too_long", "The body is over 2 KB.");
      const raw = new TextDecoder().decode(bytes);
      if (raw.trim()) {
        let json: unknown;
        try {
          json = JSON.parse(raw);
        } catch {
          return error(400, "invalid_request", "The body is not JSON.");
        }
        if (!LiveTokenRequestSchema.safeParse(json).success) return error(400, "invalid_request", "Send an empty JSON object.");
      }
      const network = liveNetworkSettings(deps.env);
      if (!network.ok) return error(503, "live_unavailable", network.problem);
      if (network.local || !network.publicUrl) {
        return error(503, "live_unavailable", "Live voice is not set up for the phone: set LIVEKIT_BIND to this Mac's tailnet address and LIVE_PUBLIC_URL.");
      }
      const keys = await resolveLiveKeys(deps.env, deps.secret);
      const keyProblem = liveKeyProblem(network.bind, keys);
      if (keyProblem) return error(503, "live_unavailable", keyProblem);
      for (const service of LIVE_SERVICES.filter((s) => !s.label.endsWith("page"))) {
        const ok = await deps
          .fetch(service.probe, { signal: AbortSignal.timeout(2_000) })
          .then((r) => r.status === 200)
          .catch(() => false);
        if (!ok) return error(503, "live_unavailable", `${service.role[0]!.toUpperCase()}${service.role.slice(1)} is not running on the Mac. Run pnpm run doctor there.`);
      }
      const room = newRoomName();
      const minted = mintRoomToken(keys, room, deps.now());
      const body: LiveTokenResponse = { url: network.publicUrl, token: minted.token, room, identity: LIVE_IDENTITY, expiresAt: minted.expiresAt };
      return Response.json(body);
    },
  };
}

/** `pnpm run doctor`'s "live: network" line: where LiveKit can be reached from, and whether that is set up safely. */
export function createLiveNetworkCheck(deps: {
  env: (name: string) => string | undefined;
  secret: (name: string) => Promise<string | undefined>;
  interfaces: () => NodeJS.Dict<Array<Pick<NetworkInterfaceInfo, "address" | "family">>>;
}): DoctorCheck {
  return {
    name: "live: network",
    async run() {
      const network = liveNetworkSettings(deps.env);
      if (!network.ok) return { status: "fail", detail: network.problem.slice(0, 300), fix: "fix LIVEKIT_BIND or LIVE_PUBLIC_URL in .env.local" };
      if (network.local) return { status: "ok", detail: "LiveKit is reachable from 127.0.0.1 only; the phone path is off" };
      const keyProblem = liveKeyProblem(network.bind, await resolveLiveKeys(deps.env, deps.secret));
      if (keyProblem) return { status: "fail", detail: keyProblem.slice(0, 300), fix: "see packages/voice-live/README.md, Phone: setting it up" };
      if (!network.publicUrl) return { status: "fail", detail: "LIVEKIT_BIND is a tailnet address but LIVE_PUBLIC_URL is not set, so the phone has nothing to connect to", fix: "set LIVE_PUBLIC_URL in .env.local" };
      const up = Object.values(deps.interfaces()).some((list) => (list ?? []).some((i) => i.address === network.bind));
      if (!up) return { status: "fail", detail: `no network interface has ${network.bind}: Tailscale is off or this Mac's tailnet address changed`, fix: "turn Tailscale on, or update LIVEKIT_BIND (tailscale ip -4)" };
      return { status: "ok", detail: `LiveKit is reachable on this Mac's tailnet address ${network.bind}; the phone connects to ${network.publicUrl}`.slice(0, 300) };
    },
  };
}
