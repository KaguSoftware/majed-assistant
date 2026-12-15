import { spawn, type ChildProcess } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_VOCABULARY_FILE } from "../src/paths.ts";
import { runBakeoff } from "../src/harness.ts";
import { MlxServer, killMlxServersNow } from "../src/runners/mlx-server.ts";
import type { Runner } from "../src/runners/types.ts";
import { loadScript } from "../src/script.ts";
import { loadVocabulary } from "../src/vocabulary.ts";

const FAKE = join(import.meta.dirname, "fixtures", "fake-mlx-server.mjs");
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const cleanup: (() => Promise<void> | void)[] = [];
const children: ChildProcess[] = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
  for (const c of children.splice(0)) c.kill("SIGKILL");
  killMlxServersNow();
  delete process.env.FAKE_TMP_DIR;
});

async function env() {
  const venv = await mkdtemp(join(tmpdir(), "venv-"));
  const tmp = await mkdtemp(join(tmpdir(), "faketmp-"));
  const state = await mkdtemp(join(tmpdir(), "state-"));
  await mkdir(join(venv, "bin"));
  const bin = join(venv, "bin", "mlx_audio.server");
  await writeFile(bin, `#!/bin/sh\nexec "${process.execPath}" "${FAKE}" "$@"\n`);
  await chmod(bin, 0o755);
  process.env.FAKE_TMP_DIR = tmp;
  const wav = join(venv, "c.wav");
  await writeFile(wav, "x");
  cleanup.push(() => rm(venv, { recursive: true, force: true }), () => rm(tmp, { recursive: true, force: true }), () => rm(state, { recursive: true, force: true }));
  const settings = { venv, exists: () => true, tmpDir: tmp, stateDir: state, startTimeoutMs: 15_000 };
  return { settings, tmp, state, wav };
}

/** Stands in for another bake-off process: alive, and with "bakeoff" on its command line. */
function fakeHarness(): ChildProcess {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1e6)", "dictation-bakeoff-fake-run"], { stdio: "ignore" });
  children.push(child);
  return child;
}

describe("item 1: two runs at once do not kill each other", () => {
  it("a second run leaves a live first run's server and its clip copies alone, and starts its own on another port", async () => {
    const { settings, tmp, wav } = await env();
    const harness = fakeHarness();
    const first = new MlxServer({ ...settings, harnessPid: harness.pid } as never);
    cleanup.push(() => first.stop());
    const firstBase = await first.start();
    await first.transcribe("m", "en", wav);
    const firstPid = (first as unknown as { child: { pid: number } }).child.pid;
    await sleep(4000 > 0 ? 300 : 0);
    const second = new MlxServer(settings as never);
    cleanup.push(() => second.stop());
    const secondBase = await second.start();
    expect(secondBase).not.toBe(firstBase);
    expect(alive(firstPid)).toBe(true);
    expect((await fetch(`${firstBase}/`)).ok).toBe(true);
    await second.transcribe("m", "en", wav);
    await second.stop();
    expect(alive(firstPid)).toBe(true);
    expect((await readdir(tmp)).filter((f) => f.endsWith(".wav")).length).toBeGreaterThanOrEqual(1);
    expect((await first.transcribe("m", "en", wav)).text).toBe("m|en|json");
  }, 40_000);
  it("a run whose harness has died is reaped by the next run, which also removes its clip copies once nothing else is running", async () => {
    const { settings, tmp, state, wav } = await env();
    const harness = fakeHarness();
    const first = new MlxServer({ ...settings, harnessPid: harness.pid } as never);
    await first.transcribe("m", "en", wav);
    const firstPid = (first as unknown as { child: { pid: number } }).child.pid;
    (first as unknown as { child: unknown }).child = undefined;
    harness.kill("SIGKILL");
    await sleep(300);
    const second = new MlxServer(settings as never);
    cleanup.push(() => second.stop());
    await second.start();
    await sleep(200);
    expect(alive(firstPid)).toBe(false);
    expect((await readdir(tmp)).filter((f) => f.endsWith(".wav"))).toEqual([]);
    expect((await readdir(state)).filter((f) => f.startsWith("mlx-server."))).toHaveLength(1);
  }, 40_000);
});

describe("item 1: a server that dies mid-run is an error, never 'unavailable'", () => {
  const clip = (id: string) => ({ id, path: `/${id}`, durationSeconds: 1, sentence: { id, lang: "en" as const, category: "short" as const, text: "push it", terms: [] } });
  it("warm-up failure after the server was up: error rows on the clips, engine stays available", async () => {
    const dead: Runner = { id: "cohere", label: "c", available: async () => ({ ok: true }), transcribe: async () => { throw new TypeError("fetch failed"); } };
    const out = await runBakeoff({ runners: [dead], clips: [clip("s01"), clip("s02")], vocabulary: [] });
    expect(out.engines[0]?.availability).toEqual({ ok: true });
    expect(out.engines[0]?.unavailableLanguages).toEqual({});
    expect(out.rows.map((r) => r.error)).toEqual(["fetch failed", "fetch failed"]);
  });
});

describe("item 2: one spelling of Kagu", () => {
  it("vocabulary: no two list terms differ only by case, and every in-list answer is spelled exactly as the script spells it", async () => {
    const vocab = (await loadVocabulary(DEFAULT_VOCABULARY_FILE)).map((t) => t.term);
    const lower = vocab.map((t) => t.toLowerCase());
    expect(lower.filter((t, i) => lower.indexOf(t) !== i)).toEqual([]);
    expect(vocab).not.toContain("KAGU");
    const script = (await loadScript()).sentences;
    const outOfList = new Set(script.flatMap((s) => s.outOfList ?? []));
    for (const t of new Set(script.flatMap((s) => s.terms))) if (!outOfList.has(t)) expect(vocab, t).toContain(t);
  });
});

import { measureWhisperWindow, parsePromptRuns, whisperRunner } from "../src/runners/whisper.ts";
import { HIS_OWN_GLOSSARY, orderVocabulary, whisperGlossaryTerms, type VocabularyTerm } from "../src/vocabulary.ts";
import { acceptHash, sentenceHash, parseScript } from "../src/script.ts";

describe("item 3: his own glossary comes first, as in the live system", () => {
  it("vocabulary: the first 12 terms are his own glossary in the stated order, and the confusable targets are inside whisper's window", async () => {
    const vocab = await loadVocabulary(DEFAULT_VOCABULARY_FILE);
    expect(vocab.slice(0, 12).map((t) => t.term)).toEqual(["Kagu OS", "Kagu", "PR", "PRs", "GitHub", "pull request", "Claude Code", "Supabase", "WhatsApp", "launchd", "worktree", "Ollama"]);
    expect([...HIS_OWN_GLOSSARY]).toEqual(vocab.slice(0, 12).map((t) => t.term));
    const window = new Set(whisperGlossaryTerms(vocab));
    for (const s of (await loadScript()).sentences.filter((x) => x.category === "confusable")) for (const t of s.targets ?? []) expect(window.has(t), `${s.id} targets ${t}`).toBe(true);
  });
  it("order: terms that are not in his glossary keep the interleave and hash rule after it", () => {
    const t = (term: string, source: VocabularyTerm["source"]): VocabularyTerm => ({ term, spoken: ["x"], heardAs: [], source, priority: 0 });
    const out = orderVocabulary([t("zzz", "repo"), t("PR", "terms"), t("Kagu OS", "terms"), t("aaa", "terms")]).map((x) => x.term);
    expect(out.slice(0, 2)).toEqual(["Kagu OS", "PR"]);
    expect(out).toHaveLength(4);
  });
});

describe("item 4: whisper's window is measured by whisper", () => {
  const runsLine = (n: number) => `whisper_print_timings:   prompt time =     9.00 ms /   ${n} runs (     0.10 ms per run)`;
  /** A fake whisper-cli: 3 tokens per 10 characters of prompt, plus the 4 start tokens, saturating at 228 like the real one. */
  const fakeExec = (calls: string[][], silent = false) => async (_f: string, args: readonly string[]) => {
    calls.push([...args]);
    const prompt = args[args.indexOf("--prompt") + 1]!;
    return { stdout: "", stderr: silent ? "nothing useful" : runsLine(Math.min(228, 4 + Math.ceil(prompt.length * 0.3))) };
  };
  const terms = Array.from({ length: 100 }, (_, i) => ({ term: `termnumber${i}`, spoken: ["x"], heardAs: [], source: "terms" as const, priority: 100 }));
  it("parse: the runs line is read and validated", () => {
    expect(parsePromptRuns(runsLine(94))).toBe(94);
    expect(parsePromptRuns("no such line")).toBeUndefined();
  });
  it("measure: the largest prefix that stays under the saturation point, found by whisper-cli with fallback off", async () => {
    const calls: string[][] = [];
    const window = await measureWhisperWindow({ cli: "w", model: "/m", exec: fakeExec(calls) }, terms);
    expect(window.basis).toBe("measured");
    const fits = (k: number) => 4 + Math.ceil(`Glossary: ${terms.slice(0, k).reverse().map((t) => t.term).join(", ")}.`.length * 0.3) < 228;
    expect(fits(window.terms.length)).toBe(true);
    expect(fits(window.terms.length + 1)).toBe(false);
    expect(window.terms).toEqual(terms.slice(0, window.terms.length).map((t) => t.term));
    expect(calls.every((c) => c.includes("-nf"))).toBe(true);
    expect(calls.length).toBeLessThan(14);
  });
  it("measure: cached for the run by the prompt's hash, so a second ask runs nothing", async () => {
    const calls: string[][] = [];
    const cache = new Map();
    await measureWhisperWindow({ cli: "w", model: "/m", exec: fakeExec(calls) }, terms, cache);
    const n = calls.length;
    await measureWhisperWindow({ cli: "w", model: "/m", exec: fakeExec(calls) }, terms, cache);
    expect(calls.length).toBe(n);
  });
  it("measure: if the line cannot be read the estimate is used and labelled as an estimate", async () => {
    const window = await measureWhisperWindow({ cli: "w", model: "/m", exec: fakeExec([], true) }, terms);
    expect(window.basis).toBe("estimate");
    expect(window.terms).toEqual(whisperGlossaryTerms(terms));
  });
  it("runner: after prepare the used terms are the measured window and the basis says so; before it, the estimate", async () => {
    const runner = whisperRunner({ cli: "w", model: "/m", exec: fakeExec([]), exists: () => true }, "turbo+prompt");
    expect(runner.vocabularyBasis?.()).toBe("estimate");
    await runner.prepare?.({ vocabulary: terms });
    expect(runner.vocabularyBasis?.()).toBe("measured");
    expect(runner.vocabularyUsed?.(terms).length).toBeGreaterThan(0);
  });
  it("harness: the vocabulary table says measured or estimate", async () => {
    const runner = whisperRunner({ cli: "w", model: "/m", exec: fakeExec([]), exists: () => true }, "turbo+prompt");
    const s = { id: "s01", lang: "en" as const, category: "short" as const, text: "push it", terms: [] };
    const out = await runBakeoff({ runners: [runner], clips: [{ id: "s01", path: "/x.wav", durationSeconds: 1, sentence: s }], vocabulary: terms });
    expect(out.engines[0]?.vocabulary?.basis).toBe("measured");
    const { markdownReport } = await import("../src/report.ts");
    expect(markdownReport(out, { generatedAt: "t", clipCount: 1 })).toMatch(/\| whisper-turbo\+prompt \| 100 \| \d+ \| 0 \| 0 \| measured \|/);
  });
});

describe("item 5: the accept list does not block scoring", () => {
  it("hashes: the sentence hash covers the text only, the accept hash is separate", () => {
    const a = parseScript({ version: 1, sentences: [{ id: "s01", lang: "en", category: "short", text: "push it", terms: [] }] }).sentences[0]!;
    const b = { ...a, accept: ["push-it"] };
    expect(sentenceHash(b)).toBe(sentenceHash(a));
    expect(acceptHash(b)).not.toBe(acceptHash(a));
  });
});
