/**
 * Voice safety tests. They block merging, like every lane's safety tests.
 *
 * - Only Majed may use the voice endpoints unless VOICE_ACCESS says otherwise.
 * - Uploads are capped at 10 MB while they are read, with or without a Content-Length.
 * - ffmpeg may only open the uploaded file itself, and only as a plain audio container.
 * - The helper's default wake allowlist only names real tools that read nothing personal and
 *   change nothing, since anything on it can be heard by whoever says the wake phrase.
 */
import { existsSync } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import type { ToolPackage, ToolPackageFactory } from "@assistant/mcp-server";
import { fakeHost } from "@assistant/mcp-server/testing";
import type { VoiceConfig } from "./config.js";
import { createToolPackage } from "./index.js";
import { createLiveTokenRoute } from "./live-token-route.js";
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
  it("voice access: with no VOICE_ACCESS set, a Kagu OS admin who is not Majed is refused on the transcribe, speak and timings endpoints", async () => {
    const routes = routesOf(await createToolPackage(fakeHost()));
    const audio = new Request("http://x/v1/voice/transcribe", { method: "POST", headers: { "content-type": "audio/m4a" }, body: new Uint8Array([1]) });
    const speak = new Request("http://x/v1/voice/speak", { method: "POST", body: JSON.stringify({ text: "hi" }) });
    const timings = new Request("http://x/v1/voice/timings", { method: "POST", body: JSON.stringify({ source: "mac", steps: { whisper: 10 } }) });
    expect((await routes["/v1/voice/transcribe"]!.handle(audio, OTHER_ADMIN)).status).toBe(403);
    expect((await routes["/v1/voice/speak"]!.handle(speak, OTHER_ADMIN)).status).toBe(403);
    expect((await routes["/v1/voice/timings"]!.handle(timings, OTHER_ADMIN)).status).toBe(403);
  });
});

describe("upload size", () => {
  /** A body with no Content-Length, sent in 1 MB pieces (or `piece`), that counts how much was pulled from it. */
  function streamedUpload(totalBytes: number, { path = "/v1/voice/transcribe", type = "audio/wav", piece = 1024 * 1024 } = {}) {
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulled >= totalBytes) return controller.close();
        const size = Math.min(piece, totalBytes - pulled);
        pulled += size;
        controller.enqueue(new Uint8Array(size));
      },
    });
    const request = new Request(`http://x${path}`, {
      method: "POST",
      headers: { "content-type": type },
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

  const KB = 1024;
  const jsonBody = { type: "application/json", piece: 4 * KB };

  it("speak route: a body with no Content-Length is stopped with 413 once it passes 64 KB, before the rest is read", async () => {
    const speak = createVoiceRoutes({ access: "owner" }, engines).find((r) => r.path === "/v1/voice/speak")!;
    const upload = streamedUpload(10 * 1024 * KB, { path: "/v1/voice/speak", ...jsonBody });
    const res = await speak.handle(upload.request, OWNER);
    expect(res.status).toBe(413);
    expect(upload.pulled()).toBeLessThanOrEqual(64 * KB + 4 * KB);
  });

  it("timings route: a body with no Content-Length is stopped with 413 once it passes 16 KB, before the rest is read", async () => {
    const timings = createVoiceRoutes({ access: "owner" }, engines).find((r) => r.path === "/v1/voice/timings")!;
    const upload = streamedUpload(10 * 1024 * KB, { path: "/v1/voice/timings", ...jsonBody });
    const res = await timings.handle(upload.request, OWNER);
    expect(res.status).toBe(413);
    expect(upload.pulled()).toBeLessThanOrEqual(16 * KB + 4 * KB);
  });

  it("live token route: a body with no Content-Length is stopped with 413 once it passes 2 KB, before the rest is read", async () => {
    const route = createLiveTokenRoute({ env: () => undefined, secret: async () => undefined, fetch: async () => new Response(null, { status: 200 }), now: () => new Date(0) });
    const upload = streamedUpload(10 * 1024 * KB, { path: "/v1/voice/live/token", type: "application/json", piece: KB });
    const res = await route.handle(upload.request, OWNER);
    expect(res.status).toBe(413);
    expect(upload.pulled()).toBeLessThanOrEqual(2 * KB + KB);
  });

  it("speak route: the longest allowed reply, all Arabic and escaped, still fits under the body limit", async () => {
    const speak = createVoiceRoutes({ access: "owner" }, engines).find((r) => r.path === "/v1/voice/speak")!;
    const text = "\\u0645".repeat(2000);
    const request = new Request("http://x/v1/voice/speak", { method: "POST", body: `{"text":"${text}"}` });
    expect((await speak.handle(request, OWNER)).status).toBe(200);
  });
});

describe("ffmpeg input", () => {
  const config: VoiceConfig = { access: "owner", whisperCli: "whisper-cli", ffmpeg: "ffmpeg", model: "/m/model.bin", whisperServer: "whisper-server", voices: { en: "Samantha", ar: "Majed", tr: "Yelda" } };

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

// ── The wake phrase's tool allowlist ──────────────────────────────────────────

const PACKAGES_DIR = fileURLToPath(new URL("../../", import.meta.url));
const SETTINGS_SWIFT = fileURLToPath(new URL("../helper/Sources/push-to-talk/Settings.swift", import.meta.url));

/** The helper's default allowlist, read from the Swift source so there is only one list. */
async function defaultWakeTools(): Promise<string[]> {
  const source = await readFile(SETTINGS_SWIFT, "utf8");
  const list = /let defaultWakeTools: \[String\] = \[([^\]]*)\]/.exec(source)?.[1];
  if (list === undefined) throw new Error("defaultWakeTools not found in Settings.swift");
  return [...list.matchAll(/"([^"]+)"/g)].map((m) => m[1]!);
}

/** The same matching rule as the helper: an entry ending in "_" or "*" is a prefix, anything else an exact name. */
function matches(entry: string, name: string): boolean {
  if (entry.endsWith("*")) return name.startsWith(entry.slice(0, -1));
  if (entry.endsWith("_")) return name.startsWith(entry);
  return name === entry;
}

/** Every tool in every tool package under packages/, built with a fake host: no network, no .env.local, no WhatsApp watcher. */
async function allRealTools() {
  const tools: { pkg: string; name: string; privacy: string; kind: string }[] = [];
  for (const dir of (await readdir(PACKAGES_DIR)).sort()) {
    const manifest = join(PACKAGES_DIR, dir, "package.json");
    if (!existsSync(manifest)) continue;
    const entry = (JSON.parse(await readFile(manifest, "utf8")) as { exports?: { ".": string } }).exports?.["."];
    if (!entry) continue;
    const mod = (await import(pathToFileURL(join(PACKAGES_DIR, dir, entry)).href)) as { createToolPackage?: ToolPackageFactory };
    if (!mod.createToolPackage) continue;
    const pkg = await mod.createToolPackage(fakeHost({ envVars: { WHATSAPP_WATCHER: "off" } }));
    for (const tool of pkg.tools) tools.push({ pkg: pkg.name, name: tool.name, privacy: tool.privacy, kind: tool.kind });
  }
  return tools;
}

describe("wake allowlist", () => {
  it("wake allowlist: the default is the web search and web fetch tools only", async () => {
    expect((await defaultWakeTools()).sort()).toEqual(["web_fetch", "web_search"]);
  });

  it("wake allowlist: every default entry names a tool that exists in the real tool packages", async () => {
    const tools = await allRealTools();
    // Guards against a broken search passing with nothing found.
    expect(tools.map((t) => t.name)).toEqual(expect.arrayContaining(["whatsapp_unread", "calendar_list_events", "web_search"]));
    const missing = (await defaultWakeTools()).filter((entry) => !tools.some((t) => matches(entry, t.name)));
    expect(missing).toEqual([]);
  }, 30_000);

  it("wake allowlist: no default entry covers a private tool or a draft tool, since its answer can be heard by anyone who says the phrase", async () => {
    const entries = await defaultWakeTools();
    const covered = (await allRealTools()).filter((t) => entries.some((e) => matches(e, t.name)));
    expect(covered.filter((t) => t.privacy !== "standard" || t.kind !== "read").map((t) => `${t.pkg}: ${t.name} (${t.privacy}, ${t.kind})`)).toEqual([]);
  }, 30_000);
});
