/**
 * Every tool package the brain loads. Each lane's package is already wired
 * in here, so a lane only fills in its own package and never edits this file.
 */
import { createDummyPackage, type HostServices, type ToolPackage, type ToolPackageFactory } from "@assistant/mcp-server";
import { createToolPackage as memory } from "@assistant/memory";
import { createToolPackage as morningSummary } from "@assistant/morning-summary";
import { createToolPackage as calendar } from "@assistant/tools-calendar";
import { createToolPackage as codeTasks } from "@assistant/tools-code-tasks";
import { createToolPackage as github } from "@assistant/tools-github";
import { createToolPackage as gmail } from "@assistant/tools-gmail";
import { createToolPackage as kaguos } from "@assistant/tools-kaguos";
import { createToolPackage as teams } from "@assistant/tools-teams";
import { createToolPackage as voice } from "@assistant/voice";
import { createToolPackage as web } from "@assistant/tools-web";
import { createToolPackage as whatsapp } from "@assistant/tools-whatsapp";

const LANE_PACKAGES: readonly ToolPackageFactory[] = [
  calendar,
  gmail,
  memory,
  web,
  kaguos,
  github,
  whatsapp,
  codeTasks,
  teams,
  voice,
  morningSummary,
];

export async function loadToolPackages(host: HostServices, options: { dummy: boolean }): Promise<ToolPackage[]> {
  const packages = await Promise.all(LANE_PACKAGES.map((create) => create(host)));
  return options.dummy ? [...packages, createDummyPackage()] : packages;
}
