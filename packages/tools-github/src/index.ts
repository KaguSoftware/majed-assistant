import type { ToolPackageFactory } from "@assistant/mcp-server";

/**
 * The github tool package. The brain already loads it, so this lane only
 * adds tools here (defineReadTool, defineDraftTool) and `doctor` checks for
 * its live dependencies. See packages/mcp-server/README.md.
 */
export const createToolPackage: ToolPackageFactory = (_host) => ({
  name: "github",
  tools: [],
  doctor: [],
});
