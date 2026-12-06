import type { DoctorCheck, DoctorResult } from "@assistant/mcp-server";
import { access } from "node:fs/promises";
import type { VoiceConfig } from "./config.js";
import { VOICES } from "./language.js";
import type { Run } from "./run.js";

const ok = (detail: string): DoctorResult => ({ status: "ok", detail });
const fail = (detail: string, fix: string): DoctorResult => ({ status: "fail", detail, fix });

export function createDoctorChecks(config: VoiceConfig, run: Run): DoctorCheck[] {
  return [
    {
      name: "whisper",
      async run() {
        try {
          await run(config.whisperCli, ["--help"], { timeoutMs: 10_000 });
        } catch (error) {
          // whisper-cli exits non-zero on --help in some builds; a missing binary is the only real failure.
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return fail("whisper-cli not found", "run: brew install whisper-cpp");
        }
        try {
          await access(config.model);
        } catch {
          return fail("model file missing", `download ggml-large-v3-turbo.bin from huggingface.co/ggerganov/whisper.cpp to ${config.model}`);
        }
        return ok("whisper-cli and the large-v3-turbo model are installed");
      },
    },
    {
      name: "ffmpeg",
      async run() {
        try {
          await run(config.ffmpeg, ["-version"], { timeoutMs: 10_000 });
          return ok("ffmpeg found");
        } catch {
          return fail("ffmpeg not found", "run: brew install ffmpeg");
        }
      },
    },
    {
      name: "macos voices",
      async run() {
        try {
          const { stdout } = await run("say", ["-v", "?"], { timeoutMs: 10_000 });
          const missing = Object.values(VOICES).filter((name) => !new RegExp(`^${name}\\s`, "m").test(stdout));
          return missing.length === 0
            ? ok(`${Object.values(VOICES).join(", ")} installed`)
            : fail(`missing voice: ${missing.join(", ")}`, "System Settings > Accessibility > Spoken Content > System Voice > Manage Voices");
        } catch {
          return fail("the say command failed", "this runs on macOS only");
        }
      },
    },
  ];
}
