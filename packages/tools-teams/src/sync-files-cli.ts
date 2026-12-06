/**
 * Downloads course files shared in this term's class teams, so the notes
 * search can index them.
 *   pnpm --filter @assistant/tools-teams run sync-files
 * Then add the printed folder to MEMORY_COURSE_DIRS (colon-separated); the
 * nightly memory re-index picks the files up.
 */
import { join } from "node:path";
import { loadConfig } from "../../../apps/brain/src/config.js";
import { loadEnvFile } from "../../../apps/brain/src/env.js";
import { createHost } from "../../../apps/brain/src/host.js";
import { TeamsAuth } from "./auth.js";
import { FILES_DIR_ENV } from "./config.js";
import { createContext } from "./context.js";
import { GraphClient } from "./graph.js";
import { ChannelFiles } from "./sources.js";
import { syncCourseFiles } from "./files-sync.js";

loadEnvFile();
const config = loadConfig();
const host = createHost({ env: process.env, dataDir: config.dataDir, supabase: config.supabase });
const graph = new GraphClient(host, new TeamsAuth(host));
const dir = host.env(FILES_DIR_ENV) || join(host.dataDir, "teams-files");

const report = await syncCourseFiles({ files: new ChannelFiles(graph), teams: createContext(host, graph).teams, fetch: host.fetch, dir });
console.log(`Course files: ${report.downloaded} downloaded, ${report.unchanged} unchanged, ${report.skipped} skipped (not PDF or text).`);
for (const p of report.problems) console.error(`PROBLEM ${p.part}: ${p.message}`);
console.log(`Folder: ${dir}\nAdd it to MEMORY_COURSE_DIRS in .env.local so the nightly re-index covers it.`);
process.exit(report.problems.length ? 1 : 0);
