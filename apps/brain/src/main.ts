/** The brain service. Started by launchd, or by `pnpm brain`. */
import { serve } from "@hono/node-server";
import { composeBrain } from "./compose.js";
import { loadConfig } from "./config.js";
import { formatDoctor } from "./doctor.js";
import { loadEnvFile } from "./env.js";
import { createMcpApp } from "./mcp-http.js";
import { shouldWarmUp } from "./model-memory.js";
import { createApi } from "./server.js";
import { startVocabularyRefresh } from "./vocabulary.js";

const DOCTOR_EVERY_MS = 15 * 60 * 1000;
const FLUSH_EVERY_MS = 60 * 1000;

loadEnvFile();
const config = loadConfig();
// ASSISTANT_PROCESS marks this as the brain service, the only process that may hold the WhatsApp send helper's port.
const { brain, auth, mcpRuns, cloud, store, host, vocabulary, check } = await composeBrain(config, { ...process.env, ASSISTANT_PROCESS: "brain" });

// Before anything can be approved: drafts a crash left half-run (a WhatsApp send) become failed, once. Never rerun.
const interrupted = await brain.gateway.recoverInterrupted().catch(() => []);
if (interrupted.length > 0) host.log.warn(`${interrupted.length} draft(s) stopped mid-run by a crash were marked failed`);

// vocabulary.json for the speech engines: written now (in the background, before the first doctor run), then
// refreshed whenever it is over an hour old (checked every 5 minutes, so a Mac that slept catches up).
const vocabularyRefresher = startVocabularyRefresh(vocabulary, config.dataDir, host.log);

async function doctor(): Promise<void> {
  const checks = await check();
  brain.health = { checkedAt: new Date().toISOString(), checks };
  const failed = checks.filter((c) => c.status === "fail");
  if (failed.length > 0) host.log.warn(`doctor: ${failed.length} failing`, { failing: failed.map((c) => c.name) });
}

// Loopback only. The tunnel maps the API port; nothing maps the MCP port.
const api = serve({ fetch: createApi(brain, auth).fetch, hostname: "127.0.0.1", port: config.port });
const mcp = serve({ fetch: createMcpApp(brain.gateway, mcpRuns).fetch, hostname: "127.0.0.1", port: config.mcpPort });

host.log.info(`brain listening on http://127.0.0.1:${config.port} (MCP on ${config.mcpPort})`);
await doctor();
process.stderr.write(`${formatDoctor(brain.health?.checks ?? [])}\n`);

// In the background: Qwen loads and reads the prompt and tools once now, so the first question does not wait.
// Since 10 Dec this includes the 30B (QWEN_PRELOAD, my call): it loads at login and stays until "offload now".
// The memory check still runs first, so a full Mac skips the load instead of swapping.
if (config.qwenPreload || shouldWarmUp(config.qwenModel)) void brain.preload().then((ready) => host.log.info(ready ? "qwen: prompt and tools read, ready for the first question" : "qwen: preload skipped (Ollama did not answer, or not enough free memory); the first question loads it"));

const timers = [
  setInterval(() => void doctor().catch(() => {}), DOCTOR_EVERY_MS),
  setInterval(() => void cloud.flush().catch(() => {}), FLUSH_EVERY_MS),
];

function shutdown(): void {
  for (const timer of timers) clearInterval(timer);
  vocabularyRefresher.stop();
  api.close();
  mcp.close();
  store.close();
  process.exit(0);
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
