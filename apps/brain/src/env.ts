import { existsSync } from "node:fs";
import path from "node:path";
import { REPO_ROOT } from "./config.js";

/** Loads .env.local from the repo root if it exists. Real environment variables win. */
export function loadEnvFile(): void {
  const file = path.join(REPO_ROOT, ".env.local");
  if (existsSync(file)) process.loadEnvFile(file);
}
