import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Caller, HostServices, ToolPackageFactory } from "@assistant/mcp-server";
import { loadSummaryConfig } from "./config.js";
import { askBrain } from "./ask.js";
import { createJobCheck } from "./job.js";
import { systemRun } from "@assistant/voice";
import { kaguosNotifier } from "./push.js";
import { runSummary, type RunDeps, type SummaryState } from "./run.js";

export * from "./config.js";
export * from "./prompt.js";
export * from "./run.js";
export * from "./ask.js";
export * from "./push.js";

const TEAMS_REFRESH_TOKEN = "teams_refresh_token";
const STATE_FILE = "morning-summary.json";

export function fileState(dataDir: string): SummaryState {
  const file = join(dataDir, STATE_FILE);
  return {
    lastDay() {
      try {
        const parsed = JSON.parse(readFileSync(file, "utf8")) as { lastDay?: unknown };
        return typeof parsed.lastDay === "string" ? parsed.lastDay : undefined;
      } catch {
        return undefined;
      }
    },
    markSent(day) {
      mkdirSync(dataDir, { recursive: true });
      writeFileSync(file, JSON.stringify({ lastDay: day }));
    },
  };
}

const json = (status: number, body: unknown) => Response.json(body, { status });

export function createSummaryRoute(deps: RunDeps) {
  let running = false;
  return {
    method: "POST" as const,
    path: "/v1/morning-summary/run",
    async handle(request: Request, caller: Caller): Promise<Response> {
      if (caller.role !== "owner") return json(403, { error: { code: "forbidden", message: "The morning summary is for Majed only." } });
      if (running) return json(200, { status: "busy" });
      const body = (await request.json().catch(() => ({}))) as { force?: unknown };
      running = true;
      try {
        return json(200, await runSummary(deps, { force: body.force === true }));
      } finally {
        running = false;
      }
    },
  };
}

/**
 * The morning summary. It has no tools for Qwen. Its one route runs inside the live brain, asks the brain's own chat
 * for the summary, and sends a "ready" push. A launchd job calls the route every ten minutes; see launchd/.
 */
export const createToolPackage: ToolPackageFactory = (host: HostServices) => {
  const config = loadSummaryConfig(host);
  const deps: RunDeps = {
    config,
    now: host.now,
    state: fileState(host.dataDir),
    ask: config.token ? askBrain({ url: config.brainUrl, token: config.token, fetch: host.fetch }) : async () => ({ ok: false, answer: "" }),
    notifier: kaguosNotifier(host),
    teamsSignedIn: async () => (await host.secrets.get(TEAMS_REFRESH_TOKEN)) !== undefined,
    log: (message, meta) => host.log.warn(message, meta),
  };
  return {
    name: "morning-summary",
    tools: [],
    doctor: [
      {
        name: "morning summary",
        async run() {
          if (!config.token) return { status: "fail", detail: "BRAIN_LOCAL_TOKEN is not set, so the summary cannot ask the brain", fix: "set BRAIN_LOCAL_TOKEN in .env.local" };
          return { status: "ok", detail: `arrives at ${config.time} (latest ${config.latest}); push ${deps.notifier ? "on" : "off: Kagu OS not configured"}` };
        },
      },
      createJobCheck({ run: systemRun }),
    ],
    routes: [createSummaryRoute(deps)],
  };
};
