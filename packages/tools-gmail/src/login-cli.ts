/**
 * Signs one Gmail account in and saves its refresh token in the macOS Keychain.
 *   pnpm --filter @assistant/tools-gmail run login personal|bau|kagu
 * Needs GOOGLE_OAUTH_CLIENT_ID and GOOGLE_OAUTH_CLIENT_SECRET (in .env.local).
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { ACCOUNTS, AccountSchema, refreshTokenSecret } from "./accounts.js";
import { oauthClientFrom } from "./oauth.js";
import { signIn } from "./login.js";

const run = promisify(execFile);

async function main(): Promise<void> {
  const account = AccountSchema.safeParse(process.argv[2]);
  if (!account.success) {
    console.error(`Usage: login <${ACCOUNTS.join("|")}>`);
    process.exit(2);
  }
  const client = oauthClientFrom((name) => process.env[name] || undefined);
  if (!client) {
    console.error("Set GOOGLE_OAUTH_CLIENT_ID and GOOGLE_OAUTH_CLIENT_SECRET in .env.local first (see packages/tools-gmail/README.md).");
    process.exit(2);
  }

  const { refreshToken, email } = await signIn({
    client,
    fetch,
    openUrl: (url) => {
      console.log(`Opening your browser. If it does not open, visit:\n\n${url}\n`);
      console.log(`Sign in with the ${account.data} account.`);
      void run("/usr/bin/open", [url]).catch(() => {});
    },
  });

  // Same Keychain service the brain reads from: "majed-assistant".
  await run("/usr/bin/security", ["add-generic-password", "-U", "-s", "majed-assistant", "-a", refreshTokenSecret(account.data), "-w", refreshToken]);
  console.log(`Saved the ${account.data} sign-in (${email}) in the Keychain. Run pnpm run doctor to check it.`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
