/**
 * Freezes my real calendar, mail, GitHub and notes once into evals/local/snapshot (gitignored).
 * Every eval run after that feeds the tools from this copy through fakes, never from live accounts.
 *
 *   tsx evals/src/snapshot.ts calendar gmail github notes
 *   SNAPSHOT_KAGUOS_BRAIN_STOPPED=yes tsx evals/src/snapshot.ts kaguos   (refreshes the Kagu OS session: only while the live brain is stopped)
 *
 * Read-only: it never sends, writes or deletes anything. No WhatsApp: the wa cases use an invented world.
 * The watcher is never started, because no tool package is loaded here.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHost } from "../../apps/brain/src/host.ts";
import { loadConfig, REPO_ROOT } from "../../apps/brain/src/config.ts";
import { createEventKitClient, createRunner, defaultHelperPath } from "../../packages/tools-calendar/src/eventkit.ts";
import { GmailApi } from "../../packages/tools-gmail/src/api.ts";
import { ACCOUNTS } from "../../packages/tools-gmail/src/accounts.ts";
import { MemoryChunkStore } from "../../packages/memory/src/memory-store.ts";
import { reindexAll, pathList } from "../../packages/memory/src/reindex.ts";
import { ingest } from "../../packages/memory/src/ingest.ts";
import { ollamaEmbedder } from "../../packages/memory/src/embed.ts";
import { DEFAULT_OLLAMA_HOST } from "../../packages/memory/src/stores.ts";
import { EVALS_DIR, loadSuite } from "./load.ts";

export const SNAPSHOT_DIR = join(EVALS_DIR, "local", "snapshot");
const save = (name: string, data: unknown) => {
  mkdirSync(SNAPSHOT_DIR, { recursive: true });
  writeFileSync(join(SNAPSHOT_DIR, name), JSON.stringify(data, null, 1));
  console.log(`saved ${name}`);
};

const suite = loadSuite();
const config = loadConfig();
const host = createHost({ env: process.env, dataDir: join(EVALS_DIR, "local", "snapshot-data"), supabase: config.supabase });

async function calendar() {
  const client = createEventKitClient(createRunner(defaultHelperPath(host.env)));
  const auth = await client.authorization();
  if (auth !== "fullAccess") throw new Error(`calendar access is "${auth}"`);
  // The fixed week plus a week either side, so "free this week" has real neighbours.
  const from = new Date(`${suite.fixedWeek.start}T00:00:00+03:00`);
  from.setDate(from.getDate() - 7);
  const to = new Date(`${suite.fixedWeek.end}T23:59:59+03:00`);
  to.setDate(to.getDate() + 7);
  const [calendars, events] = await Promise.all([client.calendars(), client.events(from, to)]);
  save("calendar.json", { from: from.toISOString(), to: to.toISOString(), calendars, events });
}

async function gmail() {
  const api = new GmailApi(host);
  const queries: Array<[string, number]> = [
    ["in:inbox newer_than:30d", 100],
    ["is:unread", 60],
    ["invoice", 20],
    ["from:parsa", 20],
    ["proposal", 20],
  ];
  for (const account of ACCOUNTS) {
    if (existsSync(join(SNAPSHOT_DIR, `gmail-${account}.json`)) && !process.env["SNAPSHOT_FORCE"]) {
      console.log(`gmail ${account}: already saved, skipping`);
      continue;
    }
    const retry = async <T>(fn: () => Promise<T>): Promise<T> => {
      for (let attempt = 0; ; attempt++) {
        try {
          return await fn();
        } catch (error) {
          if (attempt >= 5) throw error;
          await new Promise((r) => setTimeout(r, 3000 * (attempt + 1)));
        }
      }
    };
    const token = await retry(() => api.accessToken(account));
    const profile = await retry(() => api.profile(account));
    const get = async (path: string) => {
      for (let attempt = 0; ; attempt++) {
        const response = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me${path}`, { headers: { authorization: `Bearer ${token}` } }).catch(() => undefined);
        if (!response) {
          if (attempt >= 6) throw new Error(`gmail ${account} ${path.split("?")[0]}: network`);
          await new Promise((r) => setTimeout(r, 1500 * 2 ** attempt));
          continue;
        }
        if (response.ok) return response.json() as Promise<any>;
        const reason = ((await response.json().catch(() => ({}))) as any)?.error?.errors?.[0]?.reason ?? "";
        // Rate limits answer 403 or 429. Wait and retry; anything else is a real failure.
        if ((response.status === 429 || response.status >= 500 || /ratelimit/i.test(reason)) && attempt < 6) {
          await new Promise((r) => setTimeout(r, 1500 * 2 ** attempt));
          continue;
        }
        throw new Error(`gmail ${account} ${path.split("?")[0]} -> ${response.status} ${reason}`);
      }
    };
    const ids = new Set<string>();
    for (const [q, max] of queries) {
      const list = await get(`/threads?q=${encodeURIComponent(q)}&maxResults=${max}`);
      for (const t of list.threads ?? []) ids.add(t.id);
    }
    const threads: unknown[] = [];
    for (const id of ids) {
      try {
        threads.push(await get(`/threads/${id}?format=full`));
      } catch (error) {
        console.log(`gmail ${account}: skipped thread ${id}: ${(error as Error).message}`);
      }
      if (threads.length % 25 === 0) console.log(`gmail ${account}: ${threads.length}/${ids.size}`);
    }
    save(`gmail-${account}.json`, { profile, threads });
    console.log(`gmail ${account}: ${threads.length} threads`);
  }
}

async function github() {
  const token = await new Promise<string>((resolve, reject) => {
    import("node:child_process").then(({ execFile }) =>
      execFile("gh", ["auth", "token"], (e, out) => (e ? reject(e) : resolve(out.trim()))),
    );
  });
  const get = async (path: string): Promise<any> => {
    const response = await fetch(`https://api.github.com${path}`, {
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "user-agent": "assistant-eval-snapshot" },
    });
    if (!response.ok) throw new Error(`github ${path} -> ${response.status}`);
    return response.json();
  };
  const me = (await get("/user")).login as string;
  const repos: any[] = [];
  for (let page = 1; page < 6; page++) {
    const batch = await get(`/orgs/KaguSoftware/repos?per_page=100&page=${page}`);
    repos.push(...batch);
    if (batch.length < 100) break;
  }
  const issues: any[] = [];
  for (const repo of repos) {
    for (let page = 1; page < 4; page++) {
      const batch = await get(`/repos/${repo.full_name}/issues?state=open&per_page=100&page=${page}`);
      issues.push(...batch.map((i: any) => ({ repo: repo.name, owner: repo.owner.login, ...i })));
      if (batch.length < 100) break;
    }
  }
  save("github.json", { me, repos, issues });
}

async function notes() {
  const store = new MemoryChunkStore();
  const embedder = ollamaEmbedder({ host: host.env("OLLAMA_HOST") ?? DEFAULT_OLLAMA_HOST, fetch: host.fetch });
  const { reports, errors } = await reindexAll({
    store,
    embedder,
    config: { courseDirs: pathList(host.env("MEMORY_COURSE_DIRS")), repoRoots: pathList(host.env("MEMORY_REPO_ROOTS")) },
  });
  // docs/PLAN.md answers notes-08 and notes-09, and a README reader does not pick it up. Planted into the frozen copy.
  const planPath = join(REPO_ROOT, "docs", "PLAN.md");
  await ingest("course_file", [{ kind: "course_file", sourceId: planPath, title: "docs/PLAN.md", url: `file://${planPath}`, text: readFileSync(planPath, "utf8") }], { store, embedder });
  console.log(JSON.stringify({ reports, errors }));
  save("notes.json", { rows: [...store.rows.values()] });
}

/**
 * Kagu OS, read as me through the same allowlisted client the tools use (never the service role key, reads only).
 * Signing in here refreshes the Kagu OS session and writes the rotated refresh token back to the same Keychain
 * entry the brain uses ("majed-assistant" / "kaguos_refresh_token", saved before the new token is used), so it must
 * only run while the live brain is stopped. It refuses to run without SNAPSHOT_KAGUOS_BRAIN_STOPPED=yes.
 * `messages` (private direct messages) is skipped: no case reads it.
 */
async function kaguos() {
  if (process.env["SNAPSHOT_KAGUOS_BRAIN_STOPPED"] !== "yes") {
    throw new Error("kaguos: refusing to run. It refreshes the Kagu OS session, so the live brain must be stopped first. Set SNAPSHOT_KAGUOS_BRAIN_STOPPED=yes once it is.");
  }
  const { KaguosClient } = await import("../../packages/tools-kaguos/src/client.ts");
  const { READ_COLUMNS } = await import("../../packages/tools-kaguos/src/allowlist.ts");
  const { z } = await import("zod");
  const url = host.env("KAGUOS_SUPABASE_URL");
  const anonKey = host.env("KAGUOS_SUPABASE_ANON_KEY");
  if (!url || !anonKey) throw new Error("KAGUOS_SUPABASE_URL and KAGUOS_SUPABASE_ANON_KEY are not set");
  const client = new KaguosClient({ url, anonKey, accessToken: () => host.kaguos.accessToken(), fetch: host.fetch });
  const tables: Record<string, unknown[]> = {};
  for (const [table, columns] of Object.entries(READ_COLUMNS)) {
    if (table === "messages") continue;
    const shape = Object.fromEntries((columns as readonly string[]).map((c) => [c, z.unknown()]));
    tables[table] = await client.select(table as keyof typeof READ_COLUMNS, z.object(shape));
    console.log(`kaguos ${table}: ${tables[table]!.length} rows`);
  }
  save("kaguos.json", { takenAt: new Date().toISOString(), tables });
}

const steps: Record<string, () => Promise<void>> = { calendar, gmail, github, notes, kaguos };
const wanted = process.argv.slice(2);
for (const name of wanted) {
  const step = steps[name];
  if (!step) throw new Error(`unknown step "${name}"`);
  await step();
}
