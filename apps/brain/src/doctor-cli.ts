/** `pnpm run doctor`: prints one line per dependency and exits 1 if any fails. */
import { composeDoctor } from "./compose.js";
import { loadConfig } from "./config.js";
import { formatDoctor } from "./doctor.js";
import { loadEnvFile } from "./env.js";

loadEnvFile();
const { check } = await composeDoctor(loadConfig(), process.env);
const results = await check();
console.log(formatDoctor(results));
process.exit(results.some((r) => r.status === "fail") ? 1 : 0);
