/**
 * `pnpm run login`: signs the assistant in to Kagu OS as you. Asks for your
 * email and password in the terminal (the password is not shown), keeps
 * only the session's refresh token, in the macOS Keychain.
 */
import { appendFileSync, existsSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { REPO_ROOT, loadConfig } from "./config.js";
import { loadEnvFile } from "./env.js";
import { keychain, kaguosSession } from "./host.js";
import { SignInError, signInWithPassword } from "./login.js";

function ask(question: string, hidden = false): Promise<string> {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hidden) {
      // Echo nothing while the password is typed.
      const write = (rl as unknown as { _writeToOutput: (s: string) => void })._writeToOutput.bind(rl);
      (rl as unknown as { _writeToOutput: (s: string) => void })._writeToOutput = (s: string) => {
        if (s.startsWith(question)) write(s);
      };
    }
    rl.question(question, (answer) => {
      rl.close();
      if (hidden) process.stdout.write("\n");
      resolve(answer);
    });
  });
}

loadEnvFile();
const config = loadConfig();
if (!config.supabase) {
  console.error("Set KAGUOS_SUPABASE_URL and KAGUOS_SUPABASE_ANON_KEY in .env.local first.");
  process.exit(1);
}
if (!process.stdin.isTTY) {
  console.error("Run this in a terminal: it asks for your password.");
  process.exit(1);
}

const email = await ask("Kagu OS email: ");
const password = await ask("Kagu OS password: ", true);

try {
  const { userId } = await signInWithPassword({ supabase: config.supabase, email, password, secrets: keychain });
  // Prove the saved session works by refreshing it once.
  await kaguosSession({ supabase: config.supabase, secrets: keychain }).accessToken();
  console.log("Signed in. The session is saved in the Keychain under \"majed-assistant\".");

  const envFile = path.join(REPO_ROOT, ".env.local");
  if (!config.ownerUserId) {
    appendFileSync(envFile, `${existsSync(envFile) ? "\n" : ""}ASSISTANT_OWNER_USER_ID=${userId}\n`);
    console.log(`Saved your user id to .env.local as ASSISTANT_OWNER_USER_ID.`);
  } else if (config.ownerUserId !== userId) {
    console.warn(
      `Warning: ASSISTANT_OWNER_USER_ID in .env.local (${config.ownerUserId}) is not the account you just signed in with (${userId}).`,
    );
  }
} catch (error) {
  console.error(error instanceof SignInError ? error.message : `Sign-in failed: ${String(error)}`);
  process.exit(1);
}
