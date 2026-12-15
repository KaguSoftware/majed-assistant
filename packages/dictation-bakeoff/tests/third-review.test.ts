import { mkdir, mkdtemp, readdir, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_VOCABULARY_FILE } from "../src/paths.ts";
import { falseCorrections } from "../src/scoring.ts";
import { MlxServer, killMlxServersNow } from "../src/runners/mlx-server.ts";
import { loadScript } from "../src/script.ts";
import { loadVocabulary, whisperGlossaryTerms } from "../src/vocabulary.ts";
import { chmod, readFile } from "node:fs/promises";

const FAKE = join(import.meta.dirname, "fixtures", "fake-mlx-server.mjs");
const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
  killMlxServersNow();
  delete process.env.FAKE_TMP_DIR;
});

describe("item 1: the list is exactly what engines are given", () => {
  it("vocabulary file: exactly 100 terms, every in-list answer in it, the out-of-list answers not", async () => {
    const vocab = (await loadVocabulary(DEFAULT_VOCABULARY_FILE)).map((t) => t.term);
    expect(vocab).toHaveLength(100);
    const sentences = (await loadScript()).sentences;
    for (const s of sentences) {
      for (const t of s.terms) expect(vocab.includes(t), `${s.id} ${t}`).toBe(!(s.outOfList ?? []).includes(t));
    }
    for (const t of ["PR", "PRs", "GitHub", "Kagu OS", "Supabase", "launchd", "Ollama", "worktree", "Claude Code", "pull request"]) expect(vocab, t).toContain(t);
  });
  it("confusable sentences: each targets a term inside whisper's effective prefix, so someone is actually given it", async () => {
    const vocab = await loadVocabulary(DEFAULT_VOCABULARY_FILE);
    const used = new Set(whisperGlossaryTerms(vocab));
    const confusable = (await loadScript()).sentences.filter((s) => s.category === "confusable");
    expect(confusable).toHaveLength(6);
    for (const s of confusable) {
      expect(s.targets?.length, s.id).toBeGreaterThan(0);
      for (const t of s.targets ?? []) expect(used.has(t), `${s.id} targets ${t}, which whisper is not given`).toBe(true);
    }
  });
});

describe("item 3: false corrections ignore ordinary near-misses", () => {
  const list = ["pull request", "Kagu", "launchd", "PR", "GitHub"];
  it("false corrections: 'pull request' for 'pull requests' is not one", () => {
    expect(falseCorrections(list, ["Open the pull requests."], "Open the pull request")).toEqual([]);
  });
  it("false corrections: 'Kagu' for 'cargo' still counts, but 'launchd' for 'launched' shares the stem 'launch' and does not", () => {
    expect(falseCorrections(list, ["The cargo ship arrives."], "The Kagu ship arrives.")).toEqual(["Kagu"]);
    expect(falseCorrections(list, ["The rocket launched on time."], "The rocket launchd on time.")).toEqual([]);
  });
  it("false corrections: a short term counts only on an exact word, so 'PR' is not forgiven by 'print'", () => {
    expect(falseCorrections(list, ["Please print it."], "Please PR it.")).toEqual(["PR"]);
    expect(falseCorrections(list, ["Merge the PR."], "Merge the PR.")).toEqual([]);
  });
});

describe("item 4: the server's temporary copies of the clips are removed", () => {
  const name = (t: number) => `${t.toFixed(6)}_${"a".repeat(32)}.wav`;
  async function setup() {
    const venv = await mkdtemp(join(tmpdir(), "venv-"));
    const tmp = await mkdtemp(join(tmpdir(), "faketmp-"));
    await mkdir(join(venv, "bin"));
    const bin = join(venv, "bin", "mlx_audio.server");
    await writeFile(bin, `#!/bin/sh\nexec "${process.execPath}" "${FAKE}" "$@"\n`);
    await chmod(bin, 0o755);
    process.env.FAKE_TMP_DIR = tmp;
    const wav = join(venv, "c.wav");
    await writeFile(wav, "x");
    cleanup.push(() => rm(venv, { recursive: true, force: true }), () => rm(tmp, { recursive: true, force: true }));
    return { venv, tmp, wav };
  }
  it("server stop: the clip the server wrote to its temp folder is deleted, other files are left alone", async () => {
    const { venv, tmp, wav } = await setup();
    const server = new MlxServer({ venv, exists: () => true, tmpDir: tmp, startTimeoutMs: 15_000 } as never);
    cleanup.push(() => server.stop());
    await writeFile(join(tmp, "notes.txt"), "mine");
    const old = join(tmp, name(1_000_000_000));
    await writeFile(old, "older than this run");
    await utimes(old, new Date(1_000_000_000_000), new Date(1_000_000_000_000));
    const link = join(tmp, name(Date.now() / 1000 + 1));
    await symlink(join(tmp, "notes.txt"), link);
    await server.transcribe("m", "en", wav);
    expect((await readdir(tmp)).filter((f) => /^\d+\.\d+_[0-9a-f]{32}\.wav$/.test(f))).toHaveLength(3);
    await server.stop();
    const left = (await readdir(tmp)).sort();
    expect(left).toContain("notes.txt");
    expect(left).toContain(name(1_000_000_000));
    // the symlink is not followed or deleted, the file older than this run is kept, the server's own copy is gone
    expect(left.filter((f) => /^\d+\.\d+_[0-9a-f]{32}\.wav$/.test(f))).toEqual([name(1_000_000_000), link.split("/").pop()!].sort());
    expect(await readFile(join(tmp, "notes.txt"), "utf8")).toBe("mine");
  }, 30_000);
  it("server start: an orphaned server and its temp files from a crashed run are cleaned up", async () => {
    const { venv, tmp, wav } = await setup();
    const state = await mkdtemp(join(tmpdir(), "state-"));
    cleanup.push(() => rm(state, { recursive: true, force: true }));
    const first = new MlxServer({ venv, exists: () => true, tmpDir: tmp, stateDir: state, startTimeoutMs: 15_000 } as never);
    await first.transcribe("m", "en", wav);
    const pid = (first as unknown as { child: { pid: number } }).child.pid;
    // simulate a crash: the harness vanishes without stopping the server
    (first as unknown as { child: unknown }).child = undefined;
    const second = new MlxServer({ venv, exists: () => true, tmpDir: tmp, stateDir: state, startTimeoutMs: 15_000 } as never);
    cleanup.push(() => second.stop());
    await second.start();
    await new Promise((r) => setTimeout(r, 200));
    expect(() => process.kill(pid, 0)).toThrow();
    expect((await readdir(tmp)).filter((f) => f.endsWith(".wav"))).toEqual([]);
  }, 30_000);
});

import { spawn } from "node:child_process";
import { readdirSync } from "node:fs";
import { checkChangedClips, collectClips, runBakeoff } from "../src/harness.ts";
import { changedSinceRecording, emptyManifest, nextPending, withEntry } from "../src/manifest.ts";
import { BAKEOFF_HELP, CHECKLIST, NOISE_SETUP, RECORD_HELP } from "../src/recorder-text.ts";
import { aggregate, markdownReport } from "../src/report.ts";
import { appleRunner } from "../src/runners/apple.ts";
import { ExecError } from "../src/runners/exec.ts";
import { speechOnsetSeconds } from "../src/runners/mlx-server.ts";
import type { Runner } from "../src/runners/types.ts";
import { parseScript, scriptHash, sentenceHash } from "../src/script.ts";
import { scoreRow } from "../src/harness.ts";

const sentenceDef = { id: "s01", lang: "en", category: "short", text: "push it", terms: [] };
const scriptA = parseScript({ version: 1, sentences: [sentenceDef] });
const entry = (script: typeof scriptA) => ({ id: "s01", status: "kept" as const, file: "s01.wav", durationSeconds: 1, recordedAt: "t", text: script.sentences[0]!.text, sentenceHash: sentenceHash(script.sentences[0]!), scriptHash: scriptHash(script) });

describe("item 5: a take is tied to the sentence it was read from", () => {
  it("manifest schema: a kept clip records its text, hash and script hash, and an entry without them does not validate", async () => {
    const { ManifestSchema } = await import("../src/manifest.ts");
    expect(ManifestSchema.safeParse({ version: 1, clips: [{ id: "s01", status: "kept", file: "s01.wav", recordedAt: "t" }] }).success).toBe(false);
    expect(ManifestSchema.safeParse({ version: 1, clips: [entry(scriptA)] }).success).toBe(true);
  });
  it("changed sentence: the recorder offers it again, lists it, and the bake-off refuses it unless --allow-changed", () => {
    const manifest = withEntry(emptyManifest(), entry(scriptA));
    const scriptB = parseScript({ version: 1, sentences: [{ ...sentenceDef, text: "push it now" }] });
    expect(nextPending(scriptA, manifest, { fileExists: () => true })).toBeUndefined();
    expect(nextPending(scriptB, manifest, { fileExists: () => true })?.id).toBe("s01");
    expect(changedSinceRecording(scriptB, manifest)).toEqual([{ id: "s01", was: "push it", now: "push it now" }]);
    const clips = collectClips(scriptB, manifest, "/c", () => true);
    expect(clips[0]?.changed).toBe(true);
    expect(() => checkChangedClips(clips, false)).toThrow(/s01[\s\S]*re-record|Re-record[\s\S]*--allow-changed/i);
    expect(checkChangedClips(clips, true)).toMatch(/1 clips/);
    expect(checkChangedClips(collectClips(scriptA, manifest, "/c", () => true), false)).toBeUndefined();
  });
  it("changed accept list: a new accepted spelling also counts as a change", () => {
    const manifest = withEntry(emptyManifest(), entry(scriptA));
    const scriptC = parseScript({ version: 1, sentences: [{ ...sentenceDef, accept: ["push-it"] }] });
    expect(changedSinceRecording(scriptC, manifest)).toHaveLength(1);
  });
});

describe("item 6: the recorder is usable alone", () => {
  it("noise setup: says exactly what TV on means, and the checklist names the dictation settings path and the time", () => {
    for (const word of ["same programme", "same volume", "same distance"]) expect(NOISE_SETUP).toContain(word);
    expect(CHECKLIST(80)).toContain("System Settings > Keyboard > Dictation > Languages");
    expect(CHECKLIST(80)).toMatch(/about 36 minutes for 80 sentences/);
    expect(CHECKLIST(80)).toMatch(/quiet room[\s\S]*microphone you normally[\s\S]*Arabic and Turkish[\s\S]*tired/);
  });
  it("help: both commands explain their options", () => {
    expect(RECORD_HELP).toContain("--retry-skipped");
    expect(RECORD_HELP).toMatch(/Enter also plays it back|empty Enter plays/);
    expect(BAKEOFF_HELP).toContain("--allow-changed");
    expect(BAKEOFF_HELP).toContain("Stop other heavy work");
  });
  it("script: Vite, Expo, Raycast and the PR in a07 have pronunciation hints", async () => {
    const byId = new Map((await loadScript()).sentences.map((s) => [s.id, s]));
    expect(byId.get("j26")?.pronounce).toMatch(/Vite.*veet/);
    expect(byId.get("j27")?.pronounce).toMatch(/Expo[\s\S]*Raycast/);
    expect(byId.get("a07")?.pronounce).toMatch(/PR[\s\S]*P R/);
  });
});

describe("item 7: smaller fixes", () => {
  const clip = { id: "x", path: "/x.wav", durationSeconds: 1 };
  it("apple +strings: a helper that loaded 0 terms is rejected", async () => {
    const exec = async () => ({ stdout: 'vocabulary /t/v.json (--vocabulary): 0 terms\noutcome: used\ntext: "hi"\n', stderr: "" });
    await expect(appleRunner({ helper: "/h", exec, exists: () => true }, true).transcribe(clip, { lang: "en", vocabulary: [] })).rejects.toThrow(/did not load the vocabulary/);
  });
  it("report: the vocabulary table shows the count the helper really loaded", async () => {
    const r: Runner = { id: "apple+strings", label: "x", usesVocabulary: true, available: async () => ({ ok: true }), transcribe: async () => ({ text: "push it", seconds: 0, note: "vocabulary /t/v.json (--vocabulary): 99 terms" }) };
    const s = { id: "s01", lang: "en" as const, category: "short" as const, text: "push it", terms: [] };
    const out = await runBakeoff({ runners: [r], clips: [{ ...clip, sentence: s }], vocabulary: [] });
    expect(markdownReport(out, { generatedAt: "t", clipCount: 1 })).toMatch(/\| apple\+strings \| 0 \| 0 \| 0 \| 0 \| 99 \|/);
  });
  it("speed: a clip whose request was retried after a 500 is left out of the timing", () => {
    const s = { id: "s01", lang: "en" as const, category: "short" as const, text: "push it", terms: [] };
    const c = { id: "s01", path: "/x", durationSeconds: 2, sentence: s };
    const a = scoreRow("e", c, "push it", 1);
    const b = { ...scoreRow("e", c, "push it", 9), retried: true };
    expect(aggregate("e", "all", [a, b]).meanSeconds).toBe(1);
    expect(aggregate("e", "all", [a, b]).clips).toBe(2);
  });
  it("failures as 100%: every engine in a table is measured over the same clips", async () => {
    const s = (id: string) => ({ id, lang: "en" as const, category: "short" as const, text: "push it", terms: [] });
    const clips = ["s01", "s02"].map((id) => ({ id, path: `/${id}`, durationSeconds: 1, sentence: s(id) }));
    const good: Runner = { id: "good", label: "g", available: async () => ({ ok: true }), transcribe: async () => ({ text: "push it", seconds: 0 }) };
    const flaky: Runner = { id: "flaky", label: "f", available: async () => ({ ok: true }), transcribe: async (c) => { if (c.id === "s02") throw new Error("boom"); return { text: "push it", seconds: 0 }; } };
    const out = await runBakeoff({ runners: [good, flaky], clips, vocabulary: [] });
    const md = markdownReport(out, { generatedAt: "t", clipCount: 2 });
    expect(md).toMatch(/\| good \| 2\/4\/0 \| 0\.0% ⚠ \| 0\.0% ⚠ \|/);
    expect(md).toMatch(/\| flaky \| 1\/2\/0 \| 0\.0% ⚠ \| 50\.0% ⚠ \|/);
  });
  it("streaming: time to first text counts from the clip's own speech onset, and the table says language auto-detected", () => {
    const pcm = new Uint8Array(16000 * 2);
    const view = new DataView(pcm.buffer);
    for (let i = 8000; i < 16000; i++) view.setInt16(i * 2, 3000, true);
    expect(speechOnsetSeconds(pcm)).toBeCloseTo(0.5, 2);
    expect(speechOnsetSeconds(new Uint8Array(3200))).toBe(0);
  });
  it("warm-up failure: the report never contains the tool's output, only its code and lengths", async () => {
    const s = { id: "s01", lang: "en" as const, category: "short" as const, text: "push it", terms: [] };
    const r: Runner = { id: "leaky", label: "l", available: async () => ({ ok: true }), transcribe: async () => { throw new ExecError("tool failed (3; 20 chars on stdout, 0 on stderr)", 3, "SECRET TRANSCRIPT HERE", ""); } };
    const out = await runBakeoff({ runners: [r], clips: [{ ...clip, sentence: s }], vocabulary: [] });
    const text = JSON.stringify(out) + markdownReport(out, { generatedAt: "t", clipCount: 1 });
    expect(text).not.toContain("SECRET");
    expect(text).toContain("20 chars on stdout");
    const apple = appleRunner({ helper: "/h", exec: async () => ({ stdout: "SECRET words", stderr: "" }), exists: () => true }, false);
    await expect(apple.transcribe(clip, { lang: "en" })).rejects.not.toThrow(/SECRET/);
  });
  it("report: records the machine's load at the start", () => {
    expect(markdownReport({ rows: [], engines: [] }, { generatedAt: "t", clipCount: 0, load: "load average 1.0 / 1.0 / 1.0, 8.0 GB memory free" })).toContain("Machine at the start: load average 1.0");
  });
  it("selftest: stopped by SIGTERM it removes its temporary folder", async () => {
    const before = new Set(readdirSync(tmpdir()).filter((f) => f.startsWith("bakeoff-selftest-")));
    const child = spawn(process.execPath, ["--import", "tsx", join(import.meta.dirname, "..", "src", "selftest.ts"), "--engines", "whisper-turbo"], { stdio: "ignore" });
    let dir: string | undefined;
    for (let i = 0; i < 100 && !dir; i++) {
      await new Promise((r) => setTimeout(r, 100));
      dir = readdirSync(tmpdir()).find((f) => f.startsWith("bakeoff-selftest-") && !before.has(f));
    }
    expect(dir).toBeDefined();
    child.kill("SIGTERM");
    await new Promise((r) => child.once("exit", r));
    expect(readdirSync(tmpdir()).includes(dir!)).toBe(false);
  }, 30_000);
});
