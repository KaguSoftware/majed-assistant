import { describe, expect, it } from "vitest";
import { collectClips, filterClips, runBakeoff, type ScriptedClip } from "../src/harness.ts";
import { aggregateAll, markdownReport } from "../src/report.ts";
import { parseDictateTest } from "../src/runners/apple.ts";
import type { Runner } from "../src/runners/types.ts";
import { parseWhisperSeconds, whisperRunner } from "../src/runners/whisper.ts";
import { parseScript } from "../src/script.ts";
import { vocabularyPrompt, type VocabularyTerm } from "../src/vocabulary.ts";

const script = parseScript({
  version: 1,
  sentences: [
    { id: "s01", lang: "en", category: "short", text: "open PRs", terms: ["PRs"] },
    { id: "j01", lang: "en", category: "jargon", text: "check GitHub", terms: ["GitHub"] },
    { id: "t01", lang: "tr", category: "turkish", text: "taslağı onayla", terms: [] },
  ],
});
const clips: ScriptedClip[] = script.sentences.map((sentence) => ({ id: sentence.id, path: `/x/${sentence.id}.wav`, durationSeconds: 2, sentence }));

function fake(id: string, answers: Record<string, string>, extra: Partial<Runner> = {}): Runner & { calls: string[] } {
  const calls: string[] = [];
  return {
    id,
    label: id,
    calls,
    available: async () => ({ ok: true }),
    transcribe: async (clip) => {
      calls.push(clip.id);
      return { text: answers[clip.id] ?? "", seconds: 1 };
    },
    ...extra,
  };
}
const vocab: VocabularyTerm[] = [{ term: "GitHub", spoken: [], heardAs: [], source: "terms", priority: 90 }];

describe("bake-off harness", () => {
  it("harness: warms each engine up on the first clip without counting it", async () => {
    const r = fake("a", { s01: "open PRs", j01: "check GitHub", t01: "taslağı onayla" });
    const out = await runBakeoff({ runners: [r], clips, vocabulary: vocab });
    expect(r.calls).toEqual(["s01", "s01", "j01", "t01"]);
    expect(out.rows).toHaveLength(3);
  });
  it("harness: an unavailable engine is listed with its reason and produces no rows", async () => {
    const r = fake("mlx", {}, { available: async () => ({ ok: false, reason: "not installed" }) });
    const out = await runBakeoff({ runners: [r], clips, vocabulary: vocab });
    expect(out.rows).toEqual([]);
    expect(out.engines[0]?.availability).toEqual({ ok: false, reason: "not installed" });
    expect(r.calls).toEqual([]);
    expect(markdownReport(out, { generatedAt: "t", clipCount: 3 })).toContain("unavailable: not installed");
  });
  it("harness: clips in a language the engine lacks are skipped, not scored as errors", async () => {
    const r = fake("en-only", { s01: "open PRs", j01: "check GitHub" }, { languages: ["en"] });
    const out = await runBakeoff({ runners: [r], clips, vocabulary: vocab });
    expect(out.rows.map((x) => x.clipId)).toEqual(["s01", "j01"]);
    expect(out.engines[0]?.skippedLanguage).toBe(1);
  });
  it("harness: an engine that fails its warm-up clip is reported unavailable instead of failing every clip", async () => {
    const r = fake("broken", {}, { transcribe: async () => { throw new Error("no permission"); } });
    const out = await runBakeoff({ runners: [r], clips, vocabulary: vocab });
    expect(out.rows).toEqual([]);
    expect(out.engines[0]?.availability).toMatchObject({ ok: false, reason: expect.stringContaining("no permission") });
  });
  it("harness: an error on one clip is an error row, left out of the scores", async () => {
    let n = 0;
    const r = fake("flaky", {}, { transcribe: async (c) => { if (c.id === "j01" && ++n) throw new Error("boom"); return { text: "open PRs", seconds: 1 }; } });
    const out = await runBakeoff({ runners: [r], clips, vocabulary: vocab });
    expect(out.rows.find((x) => x.clipId === "j01")?.error).toBe("boom");
    expect(aggregateAll(out.rows).find((a) => a.group === "all")).toMatchObject({ clips: 2, errored: 1 });
  });
  it("harness: only plain-vocabulary variants are given the vocabulary when they ask for it", async () => {
    const seen: unknown[] = [];
    const plain = fake("plain", {}, { transcribe: async (_c, o) => { seen.push(["plain", o.vocabulary]); return { text: "x", seconds: 0 }; } });
    const plus = fake("plus", {}, { usesVocabulary: true, transcribe: async (_c, o) => { seen.push(["plus", o.vocabulary]); return { text: "x", seconds: 0 }; } });
    await runBakeoff({ runners: [plain, plus], clips: clips.slice(0, 1), vocabulary: vocab });
    expect(seen).toEqual([["plain", undefined], ["plain", undefined], ["plus", vocab], ["plus", vocab]]);
  });
  it("harness: --engines restricts which runners run", async () => {
    const a = fake("a", {});
    const b = fake("b", {});
    await runBakeoff({ runners: [a, b], clips, vocabulary: vocab, engines: ["b"] });
    expect(a.calls).toEqual([]);
  });
  it("filters: --category and --limit", () => {
    expect(filterClips(clips, { category: "jargon" }).map((c) => c.id)).toEqual(["j01"]);
    expect(filterClips(clips, { limit: 2 }).map((c) => c.id)).toEqual(["s01", "j01"]);
  });
  it("collectClips: only kept clips whose file exists", () => {
    const manifest = { version: 1 as const, clips: [
      { id: "s01", status: "kept" as const, file: "s01.wav", durationSeconds: 1, recordedAt: "t" },
      { id: "j01", status: "skipped" as const, recordedAt: "t" },
      { id: "t01", status: "kept" as const, file: "t01.wav", durationSeconds: 1, recordedAt: "t" },
    ] };
    expect(collectClips(script, manifest, "/c", (p) => p === "/c/s01.wav").map((c) => c.id)).toEqual(["s01"]);
  });
});

describe("report", () => {
  it("report: empty outputs are counted and term accuracy is exact vs any case", async () => {
    const r = fake("a", { s01: "open prs", j01: "" });
    const out = await runBakeoff({ runners: [r], clips: clips.slice(0, 2), vocabulary: vocab });
    const all = aggregateAll(out.rows).find((a) => a.group === "all")!;
    expect(all.empty).toBe(1);
    expect(all.termAccuracy).toBe(0);
    expect(all.termAccuracyCaseInsensitive).toBe(0.5);
    expect(all.wer).toBeCloseTo(2 / 4);
  });
  it("report: real-time factor is processing seconds over audio seconds", async () => {
    const out = await runBakeoff({ runners: [fake("a", { s01: "open PRs" })], clips: clips.slice(0, 1), vocabulary: vocab });
    expect(aggregateAll(out.rows)[0]?.rtf).toBe(0.5);
  });
});

describe("runner parsing", () => {
  it("whisper: seconds are total time minus model load time", () => {
    expect(parseWhisperSeconds("whisper_print_timings:     load time =   500.00 ms\nwhisper_print_timings:    total time =  1500.00 ms")).toBe(1);
    expect(parseWhisperSeconds("nothing")).toBeUndefined();
  });
  it("whisper runner: spawns whisper-cli with --prompt only for the prompt variant, no shell", async () => {
    const calls: string[][] = [];
    const exec = async (_f: string, args: readonly string[]) => { calls.push([...args]); return { stdout: " Open the PR.\n", stderr: "" }; };
    const settings = { cli: "whisper-cli", model: "/m.bin", exec, exists: () => true };
    await whisperRunner(settings, false).transcribe(clips[0]!, { lang: "en", vocabulary: vocab });
    const withPrompt = await whisperRunner(settings, true).transcribe(clips[0]!, { lang: "en", vocabulary: vocab });
    expect(calls[0]).not.toContain("--prompt");
    expect(calls[1]).toContain("--prompt");
    expect(calls[1]![calls[1]!.indexOf("--prompt") + 1]).toContain("GitHub");
    expect(withPrompt.text).toBe("Open the PR.");
  });
  it("whisper runner: reports unavailable when the model file is missing", async () => {
    const r = whisperRunner({ cli: "whisper-cli", model: "/none.bin", exists: () => false }, false);
    expect(await r.available()).toMatchObject({ ok: false });
  });
  it("vocabulary prompt: highest priority first and stays under the budget", () => {
    const many = Array.from({ length: 200 }, (_, i) => ({ term: `term${i}`, spoken: [], heardAs: [], source: "manual" as const, priority: 100 - i / 10 }));
    const p = vocabularyPrompt(many, 100);
    expect(p.length).toBeLessThanOrEqual(100);
    expect(p.startsWith("Vocabulary: term0, term1")).toBe(true);
  });
  it("apple: reads the new engine's whole-recording text from --dictate-test output", () => {
    const out = [
      'clip 1.9s, mode strict, minimum 0.50',
      '0.30s live chose: "open the PR"',
      'new engine live (0.31s after letting go): "open the P R"',
      'new engine recording: "Open the PR." — sent (confidence 0.9)',
    ].join("\n");
    expect(parseDictateTest(out)).toEqual({ text: "Open the PR.", seconds: 0.31 });
  });
  it("apple: falls back to the live line, and 'nothing' is an empty transcript", () => {
    expect(parseDictateTest('new engine live (0.40s after letting go): "push it"')).toEqual({ text: "push it", seconds: 0.4 });
    expect(parseDictateTest("new engine recording: nothing")).toEqual({ text: "", seconds: 0 });
    expect(parseDictateTest("no on-device recogniser")).toBeUndefined();
  });
});
