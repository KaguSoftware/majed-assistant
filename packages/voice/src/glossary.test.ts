import { mkdtemp, rename, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { VoiceConfig } from "./config.js";
import { createGlossary, GLOSSARY_TERMS } from "./glossary.js";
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

function setup(file: string, over: { glossary?: () => Promise<string | undefined> } = {}) {
  const { run, calls } = fakeRun();
  const logs: string[] = [];
  const log = { info: (m: string, meta?: unknown) => void logs.push(JSON.stringify([m, meta])), warn: (m: string, meta?: unknown) => void logs.push(JSON.stringify([m, meta])) };
  const routes = createVoiceRoutes({ access: "owner" }, { transcribe: createTranscriber(config, run), speak: async () => { throw new Error("unused"); }, glossary: over.glossary ?? createGlossary({ file, log }) }, log);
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
    await t.post("en");
    expect(t.prompt()).toBeUndefined();
    expect(t.logs.filter((l) => l.includes("VOCABULARY_MISSING"))).toHaveLength(1);
  });
  it("voice route: invalid, then missing, then invalid again logs each change once", async () => {
    const warns: string[] = [];
    const file = path.join(dir, "flip.json");
    const g = createGlossary({ file, log: { warn: (_m, meta) => void warns.push(JSON.stringify(meta)) } });
    await writeFile(file, "{nope");
    await g();
    await g();
    await rm(file);
    await g();
    await writeFile(file, "{nope again");
    await g();
    expect(warns.map((w) => /VOCABULARY_[A-Z_]+/.exec(w)![0])).toEqual(["VOCABULARY_INVALID", "VOCABULARY_MISSING", "VOCABULARY_INVALID"]);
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
  it("voice route: the glossary takes the first terms of the file, the highest priority last in the prompt", async () => {
    expect(GLOSSARY_TERMS).toBe(100);
    const file = path.join(dir, "cap.json");
    const names = ["ab", "cd", "ef", "gh", "ij", "kl", "mn", "op"];
    await writeFile(file, JSON.stringify({ version: 1, generatedAt: "2026-12-15T10:00:00.000Z", terms: names.map((n, i) => term(n, 90 - i)) }));
    const prompt = await createGlossary({ file, terms: 5 })();
    expect(prompt).toBe("Glossary: ij, gh, ef, cd, ab.");
    expect(prompt).not.toContain("kl");
    expect(prompt!.endsWith("ab.")).toBe(true);
  });
  it("voice route: a file sorted wrongly still gives the highest priorities", async () => {
    const file = path.join(dir, "unsorted.json");
    await writeFile(file, JSON.stringify({ version: 1, generatedAt: "2026-12-15T10:00:00.000Z", terms: [term("low", 10), term("high", 99), term("mid", 50)] }));
    expect(await createGlossary({ file, terms: 2 })()).toBe("Glossary: mid, high.");
  });
  it("voice route: a file replaced with the same size and modification time is still picked up", async () => {
    const file = path.join(dir, "swap.json");
    const when = new Date(5_000_000);
    await writeFile(file, vocab("AAAAAA"));
    await utimes(file, when, when);
    const g = createGlossary({ file });
    expect(await g()).toContain("AAAAAA");
    await writeFile(`${file}.new`, vocab("BBBBBB"));
    await utimes(`${file}.new`, when, when);
    await rename(`${file}.new`, file);
    expect(await g()).toContain("BBBBBB");
  });
  it("voice route: a vocabulary file over 1 MB gives no prompt and logs VOCABULARY_TOO_LARGE", async () => {
    const file = path.join(dir, "huge.json");
    await writeFile(file, vocab("Huge") + " ".repeat(1_100_000));
    const warns: string[] = [];
    const prompt = await createGlossary({ file, log: { warn: (_m, meta) => void warns.push(JSON.stringify(meta)) } })();
    expect(prompt).toBeUndefined();
    expect(warns.join()).toContain("VOCABULARY_TOO_LARGE");
  });
  it("voice route: an Arabic or Turkish clip never reads the glossary, an English or unmarked one does, inside the timings", async () => {
    let calls = 0;
    const t = setup(path.join(dir, "unused.json"), { glossary: async () => (calls++, undefined) });
    await t.post("ar");
    await t.post("tr");
    expect(calls).toBe(0);
    await t.post("en");
    await t.post();
    expect(calls).toBe(2);
    expect(t.logs.some((l) => /glossary \d+ms/.test(l))).toBe(true);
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
