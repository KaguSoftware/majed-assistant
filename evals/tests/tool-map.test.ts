import { describe, expect, it } from "vitest";
import { fakeHost } from "../../packages/mcp-server/src/testing.ts";
import { createCalendarPackage } from "../../packages/tools-calendar/src/index.ts";
import { createGmailPackage } from "../../packages/tools-gmail/src/index.ts";
import { createMemoryPackage } from "../../packages/memory/src/index.ts";
import { createWebPackage } from "../../packages/tools-web/src/index.ts";
import { createToolPackage as kaguos } from "../../packages/tools-kaguos/src/index.ts";
import { createGithubPackage } from "../../packages/tools-github/src/index.ts";
import { createWhatsAppPackage } from "../../packages/tools-whatsapp/src/index.ts";
import { createCodeTasksPackage } from "../../packages/tools-code-tasks/src/index.ts";
import { createTeamsPackage } from "../../packages/tools-teams/src/index.ts";
import { loadCases } from "../src/load.ts";
import { TOOLS } from "../src/schema.ts";
import { REGISTERED_NAME } from "../src/tool-map.ts";

async function registeredTools(): Promise<Set<string>> {
  const host = fakeHost();
  const packages = [
    createCalendarPackage(host),
    createGmailPackage(host),
    createMemoryPackage(host, { store: undefined }),
    createWebPackage(host),
    await kaguos(host),
    createGithubPackage(host),
    createWhatsAppPackage(host, { startWatcher: false }),
    createCodeTasksPackage(host),
    createTeamsPackage(host),
  ];
  return new Set(packages.flatMap((p) => p.tools.map((t) => t.name)));
}

describe("tool name map", () => {
  it("tool map: every tool name an eval case can use maps to a tool a real package registers", async () => {
    const registered = await registeredTools();
    for (const tool of TOOLS) {
      expect(REGISTERED_NAME[tool], `no mapping for ${tool}`).toBeDefined();
      expect(registered.has(REGISTERED_NAME[tool]), `${tool} maps to ${REGISTERED_NAME[tool]}, which no package registers`).toBe(true);
    }
  });

  it("tool map: every tool a case names is in the map", () => {
    const used = new Set<string>();
    for (const c of loadCases()) {
      for (const check of c.pass.checks) if ("tool" in check && check.tool) used.add(check.tool);
    }
    for (const tool of used) expect(REGISTERED_NAME[tool as keyof typeof REGISTERED_NAME], tool).toBeDefined();
  });
});
