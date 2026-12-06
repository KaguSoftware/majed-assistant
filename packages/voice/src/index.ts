import type { ToolPackageFactory } from "@assistant/mcp-server";
import { loadVoiceConfig } from "./config.js";
import { createDoctorChecks } from "./doctor.js";
import { createVoiceRoutes } from "./routes.js";
import { systemRun } from "./run.js";
import { createSynthesizer } from "./speak.js";
import { createTranscriber } from "./transcribe.js";

export * from "./config.js";
export * from "./language.js";
export * from "./routes.js";
export * from "./speak.js";
export * from "./transcribe.js";
export { createDoctorChecks } from "./doctor.js";
export { systemRun, type Run } from "./run.js";

/** Voice has no tools for Qwen to call. Its endpoints are the routes below, and its checks show up in `pnpm run doctor`. */
export const createToolPackage: ToolPackageFactory = (host) => {
  const config = loadVoiceConfig(host);
  return {
    name: "voice",
    tools: [],
    doctor: createDoctorChecks(config, systemRun),
    routes: createVoiceRoutes(config, { transcribe: createTranscriber(config, systemRun), speak: createSynthesizer(config, systemRun) }),
  };
};
