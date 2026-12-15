import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { VoiceConfig } from "./config.js";
import { createGlossary } from "./glossary.js";
import { createVoiceRoutes } from "./routes.js";
import type { Run } from "./run.js";
import { createTranscriber } from "./transcribe.js";

const config: VoiceConfig = { access: "owner", whisperCli: "whisper-cli", ffmpeg: "ffmpeg", model: "/m/model.bin", whisperServer: "whisper-server", voices: { en: "Ava", ar: "Majed", tr: "Yelda" } };
const owner = { userId: "u1", role: "owner" } as const;

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "glossary-"));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

const term = (name: string, priority: number) => ({ term: name, spoken: [name.toLowerCase()], heardAs: [], source: "repo" as const, priority });
const vocab = (...names: string[]) => JSON.stringify({ version: 1, generatedAt: "2026-12-15T10:00:00.000Z", terms: names.map((n, i) => term(n, 90 - i)) });

function fakeRun() {
  const calls: { command: string; args: readonly string[] }[] = [];
  const run: Run = async (command, args) => {
    calls.push({ command, args });
    if (command === "ffmpeg") await writeFile(args.at(-1) as string, new Uint8Array(100));
    else if (command === "whisper-cli") {
      const base = args[args.indexOf("-of") + 1] as string;
      await writeFile(`${base}.json`, JSON.stringify({ result: { language: "en" }, transcription: [{ text: " open a PR", offsets: { from: 0, to: 1500 } }] }));
    }
    return { stdout: "", stderr: "" };
  };
  return { run, calls };
}

function setup(file: string) {
  const { run, calls } = fakeRun();
  const logs: string[] = [];
  const log = { info: (m: string, meta?: unknown) => void logs.push(JSON.stringify([m, meta])), warn: (m: string, meta?: unknown) => void logs.push(JSON.stringify([m, meta])) };
  const routes = createVoiceRoutes({ access: "owner" }, { transcribe: createTranscriber(config, run), speak: async () => { throw new Error("unused"); }, glossary: createGlossary({ file, log }) }, log);
  const route = routes.find((r) => r.path === "/v1/voice/transcribe")!;
  const post = async (language?: string) => {
    const res = await route.handle(new Request(`http://x/v1/voice/transcribe${language ? `?language=${language}` : ""}`, { method: "POST", headers: { "content-type": "audio/wav" }, body: new Uint8Array([1, 2, 3]) }), owner);
    expect(res.status).toBe(200);
    return res;
  };
  const prompt = (): string | undefined => {
    const cli = calls.filter((c) => c.command === "whisper-cli").at(-1)!;
    const i = cli.args.indexOf("--prompt");
    return i === -1 ? undefined : (cli.args[i + 1] as string);
  };
  return { post, prompt, logs };
}

describe("voice route glossary", () => {
  it("voice route: an English clip is transcribed with the vocabulary glossary", async () => {
    const file = path.join(dir, "en.json");
    await writeFile(file, vocab("Kagu OS", "TouchPadel"));
    const t = setup(file);
    await t.post("en");
    expect(t.prompt()).toBe("Glossary: TouchPadel, Kagu OS.");
  });
  it("voice route: an unmarked clip gets the glossary", async () => {
    const file = path.join(dir, "auto.json");
    await writeFile(file, vocab("Kagu OS", "TouchPadel"));
    const t = setup(file);
    await t.post();
    expect(t.prompt()).toContain("TouchPadel");
  });
  it("voice route: an Arabic clip gets no glossary", async () => {
    const file = path.join(dir, "ar.json");
    await writeFile(file, vocab("Kagu OS"));
    const t = setup(file);
    await t.post("ar");
    expect(t.prompt()).toBeUndefined();
  });
  it("voice route: a Turkish clip gets no glossary", async () => {
    const file = path.join(dir, "tr.json");
    await writeFile(file, vocab("Kagu OS"));
    const t = setup(file);
    await t.post("tr");
    expect(t.prompt()).toBeUndefined();
  });
  it("voice route: a missing vocabulary file transcribes with no prompt", async () => {
    const t = setup(path.join(dir, "missing.json"));
    await t.post("en");
    expect(t.prompt()).toBeUndefined();
  });
  it("voice route: an invalid vocabulary file transcribes with no prompt and logs a code", async () => {
    const file = path.join(dir, "bad.json");
    await writeFile(file, "{nope");
    const t = setup(file);
    await t.post("en");
    await t.post("en");
    expect(t.prompt()).toBeUndefined();
    expect(t.logs.filter((l) => l.includes("VOCABULARY_INVALID"))).toHaveLength(1);
  });
  it("voice route: a changed vocabulary file is picked up without a restart", async () => {
    const file = path.join(dir, "change.json");
    await writeFile(file, vocab("OldTerm"));
    await utimes(file, new Date(1_000_000), new Date(1_000_000));
    const t = setup(file);
    await t.post("en");
    expect(t.prompt()).toContain("OldTerm");
    await writeFile(file, vocab("NewTerm"));
    await utimes(file, new Date(2_000_000), new Date(2_000_000));
    await t.post("en");
    expect(t.prompt()).toContain("NewTerm");
    expect(t.prompt()).not.toContain("OldTerm");
  });
  it("voice route: only the top 100 terms are used, most important first in priority", async () => {
    const file = path.join(dir, "many.json");
    const names = Array.from({ length: 150 }, (_, i) => `Term${String(i).padStart(3, "0")}`);
    await writeFile(file, JSON.stringify({ version: 1, generatedAt: "2026-12-15T10:00:00.000Z", terms: names.map((n, i) => term(n, 100 - Math.floor(i / 2))) }));
    const t = setup(file);
    await t.post("en");
    expect(t.prompt()).toContain("Term000");
    expect(t.prompt()).not.toContain("Term149");
  });
});

describe("voice route glossary safety", () => {
  it("voice safety: the prompt and the terms never appear in any log line", async () => {
    const good = path.join(dir, "log-good.json");
    await writeFile(good, vocab("SecretRepoName", "OtherSecretTerm"));
    const bad = path.join(dir, "log-bad.json");
    await writeFile(bad, `{"terms": "SecretRepoName"`);
    for (const file of [good, bad]) {
      const t = setup(file);
      await t.post("en");
      await t.post();
      await t.post("ar");
      const all = t.logs.join("\n");
      expect(all).not.toMatch(/SecretRepoName|OtherSecretTerm|Glossary/);
    }
  });
});
