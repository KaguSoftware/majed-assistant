import type { ToolPackageFactory } from "@assistant/mcp-server";
import { join } from "node:path";
import { createGlossary } from "./glossary.js";
import { loadVoiceConfig } from "./config.js";
import { createDoctorChecks } from "./doctor.js";
import { networkInterfaces } from "node:os";
import { createLiveServiceChecks } from "./live-services.js";
import { createLiveNetworkCheck, createLiveTokenRoute } from "./live-token-route.js";
import { createVoiceRoutes } from "./routes.js";
import { systemRun } from "./run.js";
import { createSynthesizer } from "./speak.js";
import { createTranscriber } from "./transcribe.js";
import { createWhisperServer } from "./whisper-server.js";

export * from "./config.js";
export * from "./language.js";
export * from "./live-services.js";
export * from "./live-settings.js";
export * from "./live-token-route.js";
export * from "./routes.js";
export * from "./speak.js";
export * from "./transcribe.js";
export * from "./timing.js";
export * from "./voices.js";
export * from "./whisper-prompt.js";
export { createWhisperServer, type WhisperEngine } from "./whisper-server.js";
export { createDoctorChecks } from "./doctor.js";
export { systemRun, type Run } from "./run.js";
export * from "./vocabulary.js";
export * from "./glossary.js";

/** Voice has no tools for Qwen to call. Its endpoints are the routes below, and its checks show up in `pnpm run doctor`. */
export const createToolPackage: ToolPackageFactory = (host) => {
  const config = loadVoiceConfig(host);
  // Started on the first question (not now), then kept loaded. Stopped with the brain.
  const whisper = createWhisperServer(config.whisperServer, config.model);
  process.once("exit", () => whisper.close());
  return {
    name: "voice",
    tools: [],
    // The live conversation services are checked here too, so the brain never loads LiveKit to check them.
    doctor: [
      ...createDoctorChecks(config, systemRun),
      ...createLiveServiceChecks({ run: systemRun, fetch: host.fetch }),
      createLiveNetworkCheck({ env: (name) => host.env(name), secret: (name) => host.secrets.get(name), interfaces: networkInterfaces }),
    ],
    routes: [
      ...createVoiceRoutes(config, { transcribe: createTranscriber(config, systemRun, whisper), speak: createSynthesizer(config, systemRun), glossary: createGlossary({ file: join(host.dataDir, "vocabulary.json"), log: host.log }) }, host.log),
      // The phone's live-talk button. Owner only; see live-token-route.ts.
      createLiveTokenRoute({ env: (name) => host.env(name), secret: (name) => host.secrets.get(name), fetch: host.fetch, now: () => host.now() }),
    ],
  };
};
