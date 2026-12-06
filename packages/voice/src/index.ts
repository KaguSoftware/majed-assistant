import type { ToolPackageFactory } from "@assistant/mcp-server";
import { loadVoiceConfig } from "./config.js";
import { createDoctorChecks } from "./doctor.js";
import { systemRun } from "./run.js";

export * from "./config.js";
export * from "./language.js";
export * from "./routes.js";
export * from "./speak.js";
export * from "./transcribe.js";
export { createDoctorChecks } from "./doctor.js";
export { systemRun, type Run } from "./run.js";

/** Voice has no tools for Qwen to call. Its endpoints are the routes from createVoiceRoutes, and its checks show up in `pnpm doctor`. */
export const createToolPackage: ToolPackageFactory = (host) => ({
  name: "voice",
  tools: [],
  doctor: createDoctorChecks(loadVoiceConfig(host), systemRun),
});
