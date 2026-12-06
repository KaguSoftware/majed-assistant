/**
 * Signs Majed's BAU account in to Teams and records what BAU allows.
 *   pnpm --filter @assistant/tools-teams run login [--channel-posts] [--send]
 * Needs TEAMS_CLIENT_ID and TEAMS_TENANT_ID (in .env.local).
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { registrationFrom } from "./auth.js";
import { runLogin } from "./login.js";

const run = promisify(execFile);
const KEYCHAIN_SERVICE = "majed-assistant";

const secrets = {
  async get(name: string): Promise<string | undefined> {
    try {
      return (await run("/usr/bin/security", ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", name, "-w"])).stdout.trim() || undefined;
    } catch {
      return undefined;
    }
  },
  async set(name: string, value: string): Promise<void> {
    await run("/usr/bin/security", ["add-generic-password", "-U", "-s", KEYCHAIN_SERVICE, "-a", name, "-w", value]);
  },
  async delete(name: string): Promise<void> {
    await run("/usr/bin/security", ["delete-generic-password", "-s", KEYCHAIN_SERVICE, "-a", name]).catch(() => {});
  },
};

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const known = new Set(["--channel-posts", "--send"]);
  const unknown = args.filter((a) => !known.has(a));
  if (unknown.length) {
    console.error(`Unknown option: ${unknown.join(" ")}\nUsage: login [--channel-posts] [--send]`);
    process.exit(2);
  }
  const app = registrationFrom((name) => process.env[name] || undefined);
  if (!app) {
    console.error("Set TEAMS_CLIENT_ID and TEAMS_TENANT_ID in .env.local first (see packages/tools-teams/README.md).");
    process.exit(2);
  }
  await runLogin({
    fetch,
    secrets,
    app,
    flags: { channelPosts: args.includes("--channel-posts"), send: args.includes("--send") },
    print: (line) => console.log(line),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => Date.now(),
  });
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
