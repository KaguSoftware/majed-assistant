/**
 * Voice safety tests. They block merging, like every lane's safety tests.
 *
 * - Only Majed may use the voice endpoints unless VOICE_ACCESS says otherwise.
 * - Uploads are capped at 10 MB while they are read, with or without a Content-Length.
 * - ffmpeg may only open the uploaded file itself, and only as a plain audio container.
 */
import { writeFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import type { ToolPackage } from "@assistant/mcp-server";
import { fakeHost } from "@assistant/mcp-server/testing";
import type { VoiceConfig } from "./config.js";
import { createToolPackage } from "./index.js";
import { createVoiceRoutes } from "./routes.js";
import type { Run } from "./run.js";
import { createTranscriber, MAX_AUDIO_BYTES } from "./transcribe.js";

const OWNER = { userId: "majed", role: "owner" } as const;
const OTHER_ADMIN = { userId: "coworker", role: "admin" } as const;

const engines = {
  transcribe: async () => ({ text: "hi", language: "en" as const, durationMs: 10 }),
  speak: async () => ({ audio: new Uint8Array([1, 2]), language: "en" as const }),
};

function routesOf(pkg: ToolPackage) {
  return Object.fromEntries((pkg.routes ?? []).map((r) => [r.path, r]));
}

describe("voice access", () => {
  it("voice access: with no VOICE_ACCESS set, a Kagu OS admin who is not Majed is refused on both endpoints", async () => {
    const routes = routesOf(await createToolPackage(fakeHost()));
    const audio = new Request("http://x/v1/voice/transcribe", { method: "POST", headers: { "content-type": "audio/m4a" }, body: new Uint8Array([1]) });
    const speak = new Request("http://x/v1/voice/speak", { method: "POST", body: JSON.stringify({ text: "hi" }) });
    expect((await routes["/v1/voice/transcribe"]!.handle(audio, OTHER_ADMIN)).status).toBe(403);
    expect((await routes["/v1/voice/speak"]!.handle(speak, OTHER_ADMIN)).status).toBe(403);
  });
});

describe("upload size", () => {
  /** A body with no Content-Length, sent in 1 MB pieces, that counts how much was pulled from it. */
  function streamedUpload(totalBytes: number) {
    const piece = 1024 * 1024;
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulled >= totalBytes) return controller.close();
        const size = Math.min(piece, totalBytes - pulled);
        pulled += size;
        controller.enqueue(new Uint8Array(size));
      },
    });
    const request = new Request("http://x/v1/voice/transcribe", {
      method: "POST",
      headers: { "content-type": "audio/wav" },
      body,
      duplex: "half",
    } as RequestInit);
    return { request, pulled: () => pulled };
  }

  it("transcribe route: an upload with no Content-Length is stopped once it passes 10 MB, before the rest is read", async () => {
    const transcribe = createVoiceRoutes({ access: "owner" }, engines).find((r) => r.path === "/v1/voice/transcribe")!;
    const upload = streamedUpload(50 * 1024 * 1024);
    expect(upload.request.headers.get("content-length")).toBeNull();
    const res = await transcribe.handle(upload.request, OWNER);
    expect(res.status).toBe(413);
    expect(upload.pulled()).toBeLessThanOrEqual(MAX_AUDIO_BYTES + 2 * 1024 * 1024);
  });

  it("transcribe route: an upload with no Content-Length under 10 MB still goes through", async () => {
    const transcribe = createVoiceRoutes({ access: "owner" }, engines).find((r) => r.path === "/v1/voice/transcribe")!;
    expect((await transcribe.handle(streamedUpload(3 * 1024 * 1024).request, OWNER)).status).toBe(200);
  });
});

describe("ffmpeg input", () => {
  const config: VoiceConfig = { access: "owner", whisperCli: "whisper-cli", ffmpeg: "ffmpeg", model: "/m/model.bin" };

  it("transcriber: ffmpeg may only open the uploaded file, as m4a/mp4, webm or wav, never a playlist or a network stream", async () => {
    const calls: { command: string; args: readonly string[] }[] = [];
    const run: Run = async (command, args) => {
      calls.push({ command, args });
      if (command === "ffmpeg") await writeFile(args.at(-1) as string, new Uint8Array(100));
      if (command === "whisper-cli") {
        await writeFile(`${args[args.indexOf("-of") + 1]}.json`, JSON.stringify({ result: { language: "en" }, transcription: [{ text: "hi" }] }));
      }
      return { stdout: "", stderr: "" };
    };
    await createTranscriber(config, run)(new Uint8Array([1, 2, 3]));
    const args = calls.find((c) => c.command === "ffmpeg")!.args;
    const input = args.indexOf("-i");
    const option = (name: string) => {
      const at = args.indexOf(name);
      // Input options only count when they come before -i.
      return at >= 0 && at < input ? args[at + 1] : undefined;
    };
    expect(option("-protocol_whitelist")).toBe("file");
    expect(option("-format_whitelist")?.split(",").sort()).toEqual(["matroska", "mov", "wav"]);
  });
});
