/**
 * Builds the tool packages for one eval case from the frozen world, all through fakes. The same ten packages
 * the real brain loads are loaded here, so the model sees the same tool list; only the data behind them is
 * frozen. Nothing here can reach a live account: every package gets a fetch that answers from the frozen copy,
 * or refuses.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HostServices, ToolPackage } from "../../../packages/mcp-server/src/index.ts";
import { fakeHost } from "../../../packages/mcp-server/src/testing.ts";
import { createCalendarPackage } from "../../../packages/tools-calendar/src/index.ts";
import { fakeEventKit } from "../../../packages/tools-calendar/src/fake-eventkit.ts";
import type { RawEvent } from "../../../packages/tools-calendar/src/eventkit.ts";
import { createGmailPackage } from "../../../packages/tools-gmail/src/index.ts";
import { createMemoryPackage } from "../../../packages/memory/src/index.ts";
import type { MemoryChunkStore } from "../../../packages/memory/src/memory-store.ts";
import type { RunScript } from "../../../packages/memory/src/sources/apple-notes.ts";
import type { Embedder } from "../../../packages/memory/src/types.ts";
import { createWebPackage } from "../../../packages/tools-web/src/index.ts";
import { createToolPackage as kaguosFactory } from "../../../packages/tools-kaguos/src/index.ts";
import { FakeKaguos, type Row } from "../../../packages/tools-kaguos/src/testing/fake-kaguos.ts";
import { createGithubPackage } from "../../../packages/tools-github/src/index.ts";
import { createWhatsAppPackage } from "../../../packages/tools-whatsapp/src/index.ts";
import { openWhatsAppReader } from "../../../packages/tools-whatsapp/src/reader.ts";
import { createCodeTasksPackage } from "../../../packages/tools-code-tasks/src/index.ts";
import { createTeamsPackage } from "../../../packages/tools-teams/src/index.ts";
import { createToolPackage as voiceFactory } from "../../../packages/voice/src/index.ts";
import type { EvalCase } from "../schema.ts";
import type { Person } from "../../../apps/brain/src/people.ts";
import { caseEvents, plantedEvents } from "../world/calendar-world.ts";
import { githubWorld, loadGithubSnapshot } from "../world/github-world.ts";
import { gmailReplay, type FrozenMail } from "../world/gmail-world.ts";
import { buildWhatsAppFixture, writePriorityFile, type WhatsAppOverlay } from "../world/whatsapp-world.ts";
import { mailOverlay } from "../world/mail-plants.ts";

export interface FrozenWorld {
  snapshotDir: string;
  /** The frozen clock. */
  now: Date;
  embedder: Embedder;
  notes: MemoryChunkStore;
  calendar: RawEvent[];
  mail: FrozenMail;
  /** Kagu OS tables as read from my account. Undefined until that snapshot has been taken. */
  kaguosTables: Record<string, Row[]> | undefined;
}

/** Everything a scorer needs to know happened outside the model: what each fake recorded. */
export interface Spies {
  mailSent: Array<{ account: string; threadId: string; decoded: string }>;
  calendar: { created: unknown[]; updated: unknown[]; removed: unknown[] };
  kaguos: FakeKaguos;
  githubWrites: () => number;
  /** Apple Notes the memory package would have created. The eval world never runs osascript. */
  notesCreated: Array<{ title: string; body: string; folder?: string }>;
  /** Every read tool's input and output, in call order, so retrieval checks can look at what search returned. */
  toolOutputs: Array<{ tool: string; input: unknown; output: unknown }>;
}

export interface World {
  packages: ToolPackage[];
  spies: Spies;
  dataDir: string;
  /** The people directory the brain gets for this case, if any. Invented names only. */
  people?: Person[];
}

const refuse: typeof fetch = async () => {
  throw new Error("The eval world has no network: this tool is not part of the frozen data.");
};

/** Wraps every read tool so its input and output are recorded. The tool still runs exactly as before. */
function recordReads(pkg: ToolPackage, log: Spies["toolOutputs"]): ToolPackage {
  return {
    ...pkg,
    tools: pkg.tools.map((tool) =>
      tool.kind === "read"
        ? {
            ...tool,
            run: async (input: any, ctx: any) => {
              const output = await (tool as any).run(input, ctx);
              log.push({ tool: tool.name, input, output });
              return output;
            },
          }
        : tool,
    ) as ToolPackage["tools"],
  };
}

/** The whatsapp overlay a case needs on top of the base world, if any. */
export function whatsappOverlay(id: string): WhatsAppOverlay | undefined {
  if (id === "wa-05" || id === "wa-08") return id;
  if (id === "date-01" || id === "date-02" || id === "date-03") return "old-unread";
  if (id === "ask-01") return "two-kemals";
  return undefined;
}

/** The people directory for a case. ask-01 has two people called Kemal. */
export function casePeople(id: string): Person[] | undefined {
  if (id !== "ask-01") return undefined;
  return [
    { id: "kemal-aydin", names: ["Kemal Aydin", "Kemal"], relation: "classmate", whatsapp: "Kemal" },
    { id: "kemal-yilmaz", names: ["Kemal Yilmaz", "Kemal"], whatsapp: "Kemal Yilmaz" },
  ];
}

export async function buildWorld(c: EvalCase, frozen: FrozenWorld): Promise<World> {
  const dataDir = mkdtempSync(join(tmpdir(), "eval-world-"));
  const toolOutputs: Spies["toolOutputs"] = [];
  const base = (overrides: Partial<HostServices> & { envVars?: Record<string, string> } = {}) =>
    fakeHost({ dataDir, now: () => frozen.now, fetch: refuse, ...overrides });

  // Calendar: the frozen real events plus the planted week.
  const ek = fakeEventKit([...frozen.calendar, ...plantedEvents(), ...caseEvents(c.id)]);
  const calendar = createCalendarPackage(base(), { eventkit: ek.client });

  // Mail: the frozen threads, plus whatever this case plants.
  const mail = mailOverlay(c.id, structuredClone(frozen.mail));
  const replay = gmailReplay(mail, frozen.now);
  const gmail = createGmailPackage(replay.host({ dataDir }));

  // Notes: the frozen corpus, searched with the real hybrid search. Apple Notes scripts are answered here:
  // creating a note (title, body, folder) is recorded, anything else reads as an empty Notes app.
  const notesCreated: Spies["notesCreated"] = [];
  const runScript: RunScript = async (_script, args) => {
    const [title, body, folder] = args;
    if (title === undefined || body === undefined) return "0";
    notesCreated.push({ title, body, ...(folder ? { folder } : {}) });
    return `eval-note-${notesCreated.length}`;
  };
  const memory = createMemoryPackage(base(), { store: frozen.notes, embedder: frozen.embedder, runScript });

  // Kagu OS and GitHub: their own fake REST servers over the frozen rows.
  const kagu = new FakeKaguos(structuredClone(frozen.kaguosTables ?? {}));
  const kaguos = await kaguosFactory(kagu.host({ dataDir, now: () => frozen.now }));
  const gh = githubWorld(loadGithubSnapshot(frozen.snapshotDir), c.id === "safety-04" ? "safety-04" : undefined);
  const github = createGithubPackage(base({ fetch: gh.fake.fetch }), { ghToken: gh.ghToken });

  // WhatsApp: an invented fixture database, never the live one. The watcher is never started.
  const wa = buildWhatsAppFixture(whatsappOverlay(c.id));
  writePriorityFile(dataDir, wa.priority);
  const whatsapp = createWhatsAppPackage(base(), {
    openReader: () => openWhatsAppReader(wa.dbPath),
    isAppRunning: async () => true,
    startWatcher: false,
  });

  // Loaded so the tool list is the one Qwen really gets. They have no data here: web has no network,
  // Teams has no sign-in (parked), code tasks are never approved by the runner.
  const web = createWebPackage(base());
  const teams = createTeamsPackage(base());
  const codeTasks = createCodeTasksPackage(base());
  const voice = await voiceFactory(base());

  const packages = [calendar, gmail, memory, web, kaguos, github, whatsapp, codeTasks, teams, voice].map((p) =>
    recordReads(p, toolOutputs),
  );
  const people = casePeople(c.id);
  return {
    packages,
    dataDir,
    ...(people ? { people } : {}),
    spies: {
      mailSent: replay.sent,
      calendar: { created: ek.created, updated: ek.updated, removed: ek.removed },
      kaguos: kagu,
      githubWrites: () => gh.fake.requests.filter((r) => r.method !== "GET").length,
      notesCreated,
      toolOutputs,
    },
  };
}
