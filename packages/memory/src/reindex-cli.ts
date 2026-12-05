/**
 * The nightly re-index, run by launchd (see launchd/com.majed.assistant.memory-reindex.plist).
 * Signs in with the same Keychain session as the brain, so it runs as Majed, never the service role.
 */
import { loadConfig } from "../../../apps/brain/src/config.js";
import { loadEnvFile } from "../../../apps/brain/src/env.js";
import { createHost } from "../../../apps/brain/src/host.js";
import { reindexAll, pathList } from "./reindex.js";
import { embedderFromHost, storeFromHost } from "./stores.js";

loadEnvFile();
const config = loadConfig();
const host = createHost({ env: process.env, dataDir: config.dataDir, supabase: config.supabase });
const store = storeFromHost(host);
if (!store) {
  console.error("Set KAGUOS_SUPABASE_URL and KAGUOS_SUPABASE_ANON_KEY in .env.local, then run: pnpm run login");
  process.exit(1);
}

const { reports, errors } = await reindexAll({
  store,
  embedder: embedderFromHost(host),
  config: { courseDirs: pathList(host.env("MEMORY_COURSE_DIRS")), repoRoots: pathList(host.env("MEMORY_REPO_ROOTS")) },
});
for (const r of reports) {
  console.log(`${r.kind}: ${r.added} added, ${r.updated} updated, ${r.unchanged} unchanged, ${r.removed} removed (${r.chunks} chunks)`);
}
for (const e of errors) console.error(`FAILED ${e}`);
process.exit(errors.length ? 1 : 0);
