/**
 * Starts the LiveKit server for live voice, as the launchd service does:
 *
 *   tsx --env-file=<repo>/.env.local src/livekit-launch.ts
 *
 * It builds the server's config from LIVEKIT_BIND (default 127.0.0.1) and
 * passes the key pair in the environment (LIVEKIT_KEYS), so no key is ever in a
 * plist, a config file or the repo. With a tailnet bind it refuses to start on
 * LiveKit's public dev key pair or a short secret, and says why in its log.
 */
import { spawn } from "node:child_process";
import { networkInterfaces, type NetworkInterfaceInfo } from "node:os";
import { fileURLToPath } from "node:url";
import { LIVEKIT_PORT, keychainSecret, liveKeyProblem, liveNetworkSettings, resolveLiveKeys, systemRun } from "@assistant/voice";

export const LIVEKIT_UDP_PORT = 7882;
/** The exit code for a refused start (EX_CONFIG). launchd retries every 10 s; the log and `pnpm run doctor` say why. */
export const REFUSED_EXIT = 78;

type Interfaces = NodeJS.Dict<Array<Pick<NetworkInterfaceInfo, "address" | "family">>>;

/**
 * The server config. Signalling and media always listen on 127.0.0.1 (the worker and the Mac's panel use
 * it); a tailnet bind adds that one address and its interface, nothing else. The TCP media fallback stays off.
 */
export function livekitConfig(bind: string, tailnetInterface: string | undefined): string {
  const addresses = bind === "127.0.0.1" ? ["127.0.0.1"] : ["127.0.0.1", bind];
  const interfaces = tailnetInterface ? ["lo0", tailnetInterface] : ["lo0"];
  return [
    `port: ${LIVEKIT_PORT}`,
    "bind_addresses:",
    ...addresses.map((a) => `  - ${a}`),
    "rtc:",
    "  tcp_port: 0",
    `  udp_port: ${LIVEKIT_UDP_PORT}`,
    `  node_ip: ${addresses.at(-1)}`,
    "  use_external_ip: false",
    "  enable_loopback_candidate: true",
    "  interfaces:",
    "    includes:",
    ...interfaces.map((i) => `      - ${i}`),
    "  ips:",
    "    includes:",
    ...addresses.map((a) => `      - ${a}/32`),
    "logging:",
    "  level: info",
    "",
  ].join("\n");
}

export type Launch = { ok: true; config: string; keys: string } | { ok: false; problem: string };

/** Everything the launcher decides before starting the server, with no side effects. */
export async function prepareLaunch(input: {
  env: (name: string) => string | undefined;
  secret: (name: string) => Promise<string | undefined>;
  interfaces: () => Interfaces;
}): Promise<Launch> {
  const network = liveNetworkSettings(input.env);
  if (!network.ok) return { ok: false, problem: network.problem };
  const keys = await resolveLiveKeys(input.env, input.secret);
  const keyProblem = liveKeyProblem(network.bind, keys);
  if (keyProblem) return { ok: false, problem: keyProblem };
  let tailnetInterface: string | undefined;
  if (!network.local) {
    tailnetInterface = Object.entries(input.interfaces()).find(([, list]) => (list ?? []).some((i) => i.address === network.bind))?.[0];
    if (!tailnetInterface) return { ok: false, problem: `no network interface has ${network.bind}: Tailscale is off or this Mac's tailnet address changed (tailscale ip -4)` };
  }
  return { ok: true, config: livekitConfig(network.bind, tailnetInterface), keys: `${keys.key}: ${keys.secret}` };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const launch = await prepareLaunch({ env: (name) => process.env[name], secret: keychainSecret(systemRun), interfaces: networkInterfaces });
  if (!launch.ok) {
    console.error(`livekit: refusing to start: ${launch.problem}`);
    process.exit(REFUSED_EXIT);
  }
  const server = spawn(process.env["LIVEKIT_SERVER"] || "livekit-server", [], {
    stdio: "inherit",
    env: { ...process.env, LIVEKIT_CONFIG: launch.config, LIVEKIT_KEYS: launch.keys },
  });
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => server.kill(signal));
  server.on("error", (error) => {
    console.error(`livekit: could not start livekit-server: ${error.message}`);
    process.exit(1);
  });
  server.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
}
