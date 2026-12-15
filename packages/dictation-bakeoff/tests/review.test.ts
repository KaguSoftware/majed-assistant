import { mkdtemp, readFile, rm, writeFile, readdir } from "node:fs/promises";
import { PassThrough } from "node:stream";
import { createInterface } from "node:readline/promises";
import { attachInterrupt } from "../src/interrupt.ts";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseBakeoffArgs } from "../src/cli.ts";
import { killAllRecordingsNow, startRecording, trimTail } from "../src/ffmpeg.ts";
import { RowSchema, filterClips, runBakeoff, scoreRow, type ScriptedClip } from "../src/harness.ts";
import { acquireRecorderLock } from "../src/lock.ts";
import { deviceChanged, emptyManifest } from "../src/manifest.ts";
import { normalize } from "../src/normalize.ts";
import { commonClipIds, markdownReport, noisePairs } from "../src/report.ts";
import { appleRunner } from "../src/runners/apple.ts";
import { ExecError } from "../src/runners/exec.ts";
import { UnavailableError, type Runner } from "../src/runners/types.ts";
import { whisperRunner } from "../src/runners/whisper.ts";
import { bestMatch, containsTerm, sentenceExact, wordErrorRate } from "../src/scoring.ts";
import { loadScript, parseScript, type Sentence } from "../src/script.ts";
import { type VocabularyTerm } from "../src/vocabulary.ts";
import { wavSeconds } from "../src/wav.ts";

const lavfi = ["-re", "-f", "lavfi", "-i", "sine=frequency=440"];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const term = (t: string, priority: number): VocabularyTerm => ({ term: t, spoken: [], heardAs: [], source: "terms", priority });

describe("recorder processes", () => {
  it("recording: stopping a lavfi recording gives a valid WAV of about the time it ran", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rec-"));
    try {
      const file = join(dir, "a.part.wav");
      const rec = startRecording(lavfi, file);
      await rec.ready;
      await sleep(1200);
      await rec.stop();
      const seconds = wavSeconds(await readFile(file));
      expect(seconds).toBeGreaterThan(0.8);
      expect(await trimTail(file, 0.15)).toBe(0.15);
      expect(wavSeconds(await readFile(file))).toBeCloseTo(seconds - 0.15, 1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 20_000);
  it("recording: Ctrl-C cleanup leaves no ffmpeg running and deletes the partial clip", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rec-"));
    try {
      const file = join(dir, "b.part.wav");
      const rec = startRecording(lavfi, file);
      await rec.ready;
      expect(alive(rec.pid!)).toBe(true);
      killAllRecordingsNow();
      for (let i = 0; i < 40 && alive(rec.pid!); i++) await sleep(50);
      expect(alive(rec.pid!)).toBe(false);
      expect(existsSync(file)).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 20_000);
  it("recording: ffmpeg that exits before capturing rejects ready instead of hanging", async () => {
    const rec = startRecording(["-f", "lavfi", "-i", "nonexistent_source_xyz"], join(tmpdir(), "never.part.wav"));
    await expect(rec.ready).rejects.toThrow();
  }, 20_000);
  it("recorder lock: refuses a live recorder, explains a live non-recorder, kills a dead recorder's ffmpeg and clears partial files", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lock-"));
    try {
      const lockFile = join(dir, "recording.lock");
      await writeFile(lockFile, JSON.stringify({ pid: 111 }));
      await expect(acquireRecorderLock(dir, { isAlive: () => true, commandOf: () => "node tsx src/record.ts" })).rejects.toThrow(/another recorder \(pid 111\)/);
      await expect(acquireRecorderLock(dir, { isAlive: () => true, commandOf: () => "/usr/bin/vim notes.txt" })).rejects.toThrow(/not a recorder[\s\S]*rm "/);
      const killed: number[] = [];
      await writeFile(lockFile, JSON.stringify({ pid: 111, ffmpegPid: 222 }));
      await writeFile(join(dir, "s01.part.wav"), "x");
      const lock = await acquireRecorderLock(dir, { isAlive: (p) => p === 222, commandOf: () => `ffmpeg -i :1 ${dir}/s01.part.wav`, kill: (p) => killed.push(p) });
      expect(killed).toEqual([222]);
      expect(await readdir(dir)).toEqual(["recording.lock"]);
      await lock.setFfmpegPid(333);
      expect(JSON.parse(await readFile(lockFile, "utf8"))).toEqual({ pid: process.pid, ffmpegPid: 333 });
      await lock.release();
      expect(await readdir(dir)).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  it("recorder lock: a reused ffmpeg pid that is not our ffmpeg is left alone", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lock-"));
    try {
      await writeFile(join(dir, "recording.lock"), JSON.stringify({ pid: 111, ffmpegPid: 222 }));
      const killed: number[] = [];
      await acquireRecorderLock(dir, { isAlive: (p) => p === 222, commandOf: () => "/usr/bin/some-other-program", kill: (p) => killed.push(p) });
      expect(killed).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  it("recording: ffmpeg that never delivers audio is killed after the timeout with the device named", async () => {
    // a lavfi source that produces no frames for longer than the timeout
    const rec = startRecording(["-f", "lavfi", "-i", "sine=frequency=440:duration=0", "-f", "lavfi", "-i", "anullsrc"], join(tmpdir(), "slow.part.wav"), { deviceName: "Test Mic", readyTimeoutMs: 1 });
    await expect(rec.ready).rejects.toThrow(/"Test Mic"|stopped before/);
  }, 20_000);
  it("recording: Ctrl-C through readline's SIGINT handler kills ffmpeg and deletes the partial clip", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rec-"));
    try {
      const file = join(dir, "c.part.wav");
      const rec = startRecording(lavfi, file);
      await rec.ready;
      const input = new PassThrough();
      const rl = createInterface({ input, output: new PassThrough(), terminal: true });
      const exits: number[] = [];
      attachInterrupt(rl, { exit: (c) => exits.push(c), log: () => {} });
      input.write("\u0003");
      for (let i = 0; i < 60 && alive(rec.pid!); i++) await sleep(50);
      rl.close();
      expect(exits).toEqual([130]);
      expect(alive(rec.pid!)).toBe(false);
      expect(existsSync(file)).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 20_000);
  it("manifest: resuming with a different microphone is flagged, the same one or a fresh manifest is not", () => {
    const m = { ...emptyManifest(), device: "MacBook Pro Microphone", clips: [{ id: "s01", status: "skipped" as const, recordedAt: "t" }] };
    expect(deviceChanged(m, "iPhone Microphone")).toBe("MacBook Pro Microphone");
    expect(deviceChanged(m, "MacBook Pro Microphone")).toBeUndefined();
    expect(deviceChanged({ ...emptyManifest(), device: "X" }, "Y")).toBeUndefined();
  });
});

describe("normalisation and matching", () => {
  it("arabic: alef, ta marbuta and alef maqsura forms are folded, strict mode keeps them", () => {
    expect(normalize("أحمد إلى مدرسة", "ar")).toEqual(["احمد", "الي", "مدرسه"]);
    expect(normalize("أحمد", "ar", { strict: true })).toEqual(["أحمد"]);
    expect(wordErrorRate("مدرسة", "مدرسه", "ar")).toBe(0);
    expect(wordErrorRate("مدرسة", "مدرسه", "ar", true)).toBe(1);
  });
  it("arabic: Arabic-Indic digits equal Latin digits", () => expect(normalize("٣ و ۴", "ar")).toEqual(["3", "و", "4"]));
  it("numbers: ordinary Turkish and English words are never folded into digits", () => {
    expect(normalize("on altı yedi bir", "tr")).toEqual(["on", "altı", "yedi", "bir"]);
    expect(normalize("five on", "en")).toEqual(["five", "on"]);
    expect(wordErrorRate("saat dokuzda", "saat 9'da", "tr")).toBeGreaterThan(0);
  });
  it("arabic: a tatweel before a Latin term splits it so 'الـPR' is two words and PR still matches", () => {
    expect(normalize("افتح الـPR الجديد", "ar")).toEqual(["افتح", "ال", "pr", "الجديد"]);
    expect(containsTerm("افتح الـPR الجديد في Kagu OS", "PR", false)).toBe(true);
    expect(containsTerm("افتح الـPR الجديد في Kagu OS", "Kagu OS", false)).toBe(true);
  });
  it("term accuracy: U+2010 and U+2011 hyphens match a plain hyphen", () => {
    expect(containsTerm("push toofi‐op now", "toofi-op", false)).toBe(true);
    expect(containsTerm("push toofi‑op now", "toofi-op", false)).toBe(true);
  });
  it("term accuracy: \"PR's\" counts for 'PRs' only case-insensitively", () => {
    expect(containsTerm("the PR's", "PRs", false)).toBe(false);
    expect(containsTerm("the PR's", "PRs", true)).toBe(true);
  });
  it("term accuracy: 'Kagu' does not hit inside 'Kagu-video' and 'Kagu-OS' stays a miss for 'Kagu OS'", () => {
    expect(containsTerm("open Kagu-video", "Kagu", false)).toBe(false);
    expect(containsTerm("open Kagu-OS", "Kagu OS", true)).toBe(false);
    expect(containsTerm("open Kagu now", "Kagu", false)).toBe(true);
  });
  it("accept list: the reference with the fewest errors wins, not the lowest rate", () => {
    const e = bestMatch(["x y", "a b c d e f g h i j"], "a b c", "en");
    expect(e.refWords).toBe(2);
    expect(e.substitutions + e.deletions + e.insertions).toBe(3);
  });
  it("term accuracy: 'PR-123' counts for 'PR' but 'PR-draft' does not", () => {
    expect(containsTerm("merge PR-123 now", "PR", false)).toBe(true);
    expect(containsTerm("merge PR-draft now", "PR", false)).toBe(false);
  });
  it("accept list: the reference with the fewest errors wins, ties go to the first (see also spoken forms)", () => {
    expect(bestMatch(["a b", "a b"], "a b", "en").refWords).toBe(2);
  });
  it("accept list: WER is taken against the best-matching accepted reference", () => {
    const e = bestMatch(["Son e-postalarımı özetle.", "Son epostalarımı özetle."], "son epostalarımı özetle", "tr");
    expect(e.substitutions + e.deletions + e.insertions).toBe(0);
    expect(sentenceExact(["a b", "a-b"], "A B.", "en")).toBe(true);
    expect(sentenceExact(["a b"], "", "en")).toBe(false);
  });
});

describe("script rules", () => {
  it("script: en-US spellings, Turkish and Arabic fixes, one spelling of Kagu, capitalised Whisper", async () => {
    const script = await loadScript();
    const byId = new Map(script.sentences.map((s) => [s.id, s]));
    expect(script.sentences.map((s) => s.text).join(" ")).not.toMatch(/summaris|colour|organis|analyse/i);
    expect(byId.get("t04")?.text).toBe("Anneme akşam geleceğimi yaz.");
    expect(byId.get("t07")?.text).toBe("Yarın öğleden sonra için bir hatırlatıcı kur.");
    expect(byId.get("a07")?.text).toBe("افتح الـPR الجديد في Kagu OS");
    const all = script.sentences.flatMap((s) => s.terms);
    expect(all).not.toContain("KAGU");
    expect(all).toContain("Whisper");
    expect(all).not.toContain("whisper");
  });
  it("script: sentences with symbols or paths carry a spoken hint", async () => {
    const script = await loadScript();
    expect(script.sentences.find((s) => s.id === "j02")?.spoken).toContain("lane slash voice");
    for (const s of script.sentences.filter((s) => /[/]/.test(s.text) && s.lang === "en")) expect(s.spoken, s.id).toBeTruthy();
  });
  it("script: repeatOf must point at an earlier sentence with the same language and terms", () => {
    const a = { id: "s01", lang: "en", category: "jargon", text: "open the PR", terms: ["PR"] };
    const n = { id: "n01", lang: "en", category: "noise", text: "open the PR", terms: ["PR"], repeatOf: "s01" };
    expect(() => parseScript({ version: 1, sentences: [a, n] })).not.toThrow();
    expect(() => parseScript({ version: 1, sentences: [n, a] })).toThrow(/earlier/);
    expect(() => parseScript({ version: 1, sentences: [a, { ...n, lang: "tr" }] })).toThrow(/lang/);
    expect(() => parseScript({ version: 1, sentences: [a, { ...n, terms: [] }] })).toThrow(/terms/);
  });
});

const sentence = (id: string, over: Partial<Sentence> = {}): Sentence => ({ id, lang: "en", category: "short", text: "open PRs", terms: ["PRs"], ...over });
const clip = (s: Sentence, seconds = 2): ScriptedClip => ({ id: s.id, path: `/x/${s.id}.wav`, durationSeconds: seconds, sentence: s });
function fake(id: string, answer: (c: ScriptedClip) => string, extra: Partial<Runner> = {}): Runner {
  return { id, label: id, available: async () => ({ ok: true }), transcribe: async (c) => ({ text: answer(clip(sentence(c.id))), seconds: 1 }), ...extra };
}

describe("harness and report", () => {
  it("harness: a language the engine lacks a model for is unavailable for that language only, not a score", async () => {
    const tr = sentence("t01", { lang: "tr", category: "turkish", text: "taslağı onayla", terms: [] });
    const en = sentence("s01");
    const r = fake("apple", () => "open PRs", { transcribe: async (c) => { if (c.id === "t01") throw new UnavailableError("tr-TR model not installed"); return { text: "open PRs", seconds: 0 }; }, speedComparable: false });
    const out = await runBakeoff({ runners: [r], clips: [clip(en), clip(tr)], vocabulary: [] });
    expect(out.engines[0]?.unavailableLanguages).toEqual({ tr: "tr-TR model not installed" });
    expect(out.rows.map((x) => x.lang)).toEqual(["en"]);
    const md = markdownReport(out, { generatedAt: "t", clipCount: 2 });
    expect(md).toContain("unavailable for tr: tr-TR model not installed");
    expect(md).toContain("n/a (not comparable)");
  });
  it("harness: every + engine gets the same top-100 list and the report counts answer terms given and used", async () => {
    const vocab = Array.from({ length: 150 }, (_, i) => term(`w${String(i).padStart(3, "0")}`, 100));
    const seen: number[] = [];
    const a = fake("a+", () => "x", { usesVocabulary: true, transcribe: async (_c, o) => { seen.push(o.vocabulary!.length); return { text: "x", seconds: 0 }; } });
    const b = fake("b+", () => "x", { usesVocabulary: true, vocabularyUsed: (v) => v.slice(0, 10).map((t) => t.term) });
    const out = await runBakeoff({ runners: [a, b], clips: [clip(sentence("s01", { terms: ["w001", "w050", "w120"] }))], vocabulary: vocab });
    expect(new Set(seen)).toEqual(new Set([100]));
    expect(out.engines[0]?.vocabulary).toEqual({ given: 100, used: 100, answersGiven: 2, answersUsed: 2, basis: "exact" });
    expect(out.engines[1]?.vocabulary).toEqual({ given: 100, used: 10, answersGiven: 2, answersUsed: 1, basis: "exact" });
    const md = markdownReport(out, { generatedAt: "t", clipCount: 1 });
    expect(md).toMatch(/\| b\+ \| 100 \| 10 \| 2 \| 1 \| exact \|/);
  });
  it("report: per-language headline tables, n per cell and a warning under 50 words", async () => {
    const out = await runBakeoff({ runners: [fake("a", () => "open PRs")], clips: [clip(sentence("s01")), clip(sentence("t01", { lang: "tr", category: "turkish", text: "tamam", terms: [] }))], vocabulary: [] });
    const md = markdownReport(out, { generatedAt: "t", clipCount: 2 });
    expect(md).toContain("## English (headline)");
    expect(md).toContain("## Turkish (headline)");
    expect(md).toMatch(/\| a \| 1\/2\/1 \| 0\.0% ⚠/);
  });
  it("report: the 'all' row covers only clips every listed engine completed", async () => {
    const flaky = fake("flaky", () => "open PRs", { transcribe: async (c) => { if (c.id === "s02") throw new Error("boom"); return { text: "open PRs", seconds: 0 }; } });
    const out = await runBakeoff({ runners: [fake("ok", () => "open PRs"), flaky], clips: [clip(sentence("s01")), clip(sentence("s02"))], vocabulary: [] });
    expect([...commonClipIds(out.rows)]).toEqual(["s01"]);
    expect(markdownReport(out, { generatedAt: "t", clipCount: 2 })).toContain("only the 1 clips every listed engine completed");
  });
  it("report: failures as 100% counts an errored clip as all words wrong", async () => {
    const flaky = fake("flaky", () => "open PRs", { transcribe: async (c) => { if (c.id === "s02") throw new Error("boom"); return { text: "open PRs", seconds: 0 }; } });
    const out = await runBakeoff({ runners: [flaky], clips: [clip(sentence("s01")), clip(sentence("s02"))], vocabulary: [] });
    expect(markdownReport(out, { generatedAt: "t", clipCount: 2 })).toMatch(/\| flaky \| 1\/2\/1 \| 0\.0% ⚠ \| 50\.0% ⚠/);
  });
  it("report: noise minus clean pairs each noise clip with the one it repeats", async () => {
    const clean = sentence("s01");
    const noisy = sentence("n01", { category: "noise", repeatOf: "s01" });
    const r = fake("a", (c) => (c.id === "n01" ? "open the PRs" : "open PRs"));
    const out = await runBakeoff({ runners: [r], clips: [clip(clean), clip(noisy)], vocabulary: [] });
    expect(noisePairs(out.rows, new Map([["n01", "s01"]]))).toEqual([{ engine: "a", pairs: 1, clean: 0, noise: 0.5, delta: 0.5 }]);
    expect(markdownReport(out, { generatedAt: "t", clipCount: 2, repeatOf: new Map([["n01", "s01"]]) })).toContain("+50.0 pts");
  });
  it("report: lists whether 'approved' came out exactly, and whole-sentence accuracy for short clips", async () => {
    const approved = sentence("s05", { text: "approved", terms: [] });
    const out = await runBakeoff({ runners: [fake("a", () => "Approved it."), fake("b", () => "approved")], clips: [clip(approved)], vocabulary: [] });
    const md = markdownReport(out, { generatedAt: "t", clipCount: 1 });
    expect(md).toContain('| a | 0.0% | 0.0% | no, heard "Approved it." |');
    expect(md).toContain("| b | 100.0% | 100.0% | yes |");
  });
  it("false corrections: ordinary words turned into a list term are counted, on the confusable sentences separately, and term accuracy splits into given and not given per engine", async () => {
    const c = clip(sentence("c01", { category: "confusable", text: "The cargo ship arrives.", terms: [], targets: ["Kagu"] }));
    const j = clip(sentence("j21", { category: "jargon", text: "Add a Terraform module for Kagu.", terms: ["Terraform", "Kagu"], outOfList: ["Terraform"] }));
    const vocab = [term("Kagu", 100), term("Qwen", 100)];
    const r = fake("a", (x) => (x.id === "c01" ? "The Kagu ship arrives." : "Add a terraform module for Kagu."), { usesVocabulary: true, vocabularyUsed: () => ["Kagu"] });
    const none = fake("b", (x) => (x.id === "c01" ? "The cargo ship arrives." : "Add a terraform module for Kagu."));
    const out = await runBakeoff({ runners: [r, none], clips: [c, j], vocabulary: vocab });
    const row = (e: string, id: string) => out.rows.find((x) => x.engine === e && x.clipId === id)!;
    expect(row("a", "c01")).toMatchObject({ falseCorrections: 1, falseCorrectionTerms: ["Kagu"] });
    expect(row("a", "j21")).toMatchObject({ termGivenTotal: 1, termGivenExact: 1, termNotGivenTotal: 1, termNotGivenExact: 0, vocabularyUsedCount: 1 });
    expect(row("b", "j21")).toMatchObject({ termGivenTotal: 0, termNotGivenTotal: 2, termNotGivenExact: 1 });
    expect(out.engines[0]?.usedTerms).toEqual(["Kagu"]);
    const md = markdownReport(out, { generatedAt: "t", clipCount: 2 });
    expect(md).toContain("...on confusable sentences");
    expect(md).toMatch(/\| a \| 2\/\d+\/2 \|.*\| 1 \| 1 \|/);
  });
  it("rows.json: every row validates against RowSchema", async () => {
    const out = await runBakeoff({ runners: [fake("a", () => "open PRs")], clips: [clip(sentence("s01"))], vocabulary: [] });
    for (const row of JSON.parse(JSON.stringify(out.rows))) expect(() => RowSchema.parse(row)).not.toThrow();
    expect(scoreRow("a", clip(sentence("s01")), "x", 1).sentenceExact).toBe(false);
  });
  it("limit: --limit takes a spread across categories, not the first n of one", () => {
    const clips = [...["s01", "s02", "s03"].map((i) => clip(sentence(i))), ...["j01", "j02", "j03"].map((i) => clip(sentence(i, { category: "jargon" })))];
    expect(filterClips(clips, { limit: 4 }).map((c) => c.id)).toEqual(["s01", "s02", "j01", "j02"]);
  });
});

describe("runners", () => {
  const vocab = [term("GitHub", 100)];
  const wavClip = { id: "s01", path: "/x/s01.wav", durationSeconds: 1 };
  it("whisper: every variant gets the script language except whisper-turbo-auto, which passes -l auto", async () => {
    const calls: string[][] = [];
    const exec = async (_f: string, a: readonly string[]) => { calls.push([...a]); return { stdout: "x", stderr: "" }; };
    const settings = { cli: "w", model: "/m", exec, exists: () => true };
    await whisperRunner(settings, "turbo").transcribe(wavClip, { lang: "ar" });
    const auto = whisperRunner(settings, "turbo-auto");
    await auto.transcribe(wavClip, { lang: "ar" });
    expect(auto.id).toBe("whisper-turbo-auto");
    expect(calls[0]![calls[0]!.indexOf("-l") + 1]).toBe("ar");
    expect(calls[1]![calls[1]!.indexOf("-l") + 1]).toBe("auto");
  });
  it("apple: passes --locale, --no-vocabulary for plain and a unique vocabulary file for +strings that is deleted afterwards", async () => {
    const calls: string[][] = [];
    let fileDuring = "";
    const exec = async (_f: string, a: readonly string[]) => {
      calls.push([...a]);
      const i = a.indexOf("--vocabulary");
      if (i >= 0) fileDuring = await readFile(a[i + 1]!, "utf8");
      const vocabularyLine = i >= 0 ? "vocabulary /tmp/v.json (--vocabulary): 3 terms" : "vocabulary off (--no-vocabulary)";
      return { stdout: `${vocabularyLine}\noutcome: used\ntext: "hi"\n`, stderr: "" };
    };
    const settings = { helper: "/h", exec, exists: () => true };
    await appleRunner(settings, false).transcribe(wavClip, { lang: "tr" });
    await appleRunner(settings, true).transcribe(wavClip, { lang: "en", vocabulary: vocab });
    expect(calls[0]).toEqual(["--dictate-test", "/x/s01.wav", "--locale", "tr", "--no-vocabulary"]);
    const file = calls[1]![calls[1]!.indexOf("--vocabulary") + 1]!;
    expect(JSON.parse(fileDuring).terms[0].term).toBe("GitHub");
    expect(existsSync(file)).toBe(false);
  });
  it("apple: exit 1 with 'model is not installed' becomes UnavailableError for that language", async () => {
    const stdout = readFileSync(join(import.meta.dirname, "fixtures", "apple-tr-model-missing.txt"), "utf8");
    const exec = async () => { throw new ExecError("exit 1", 1, stdout, ""); };
    await expect(appleRunner({ helper: "/h", exec, exists: () => true }, false).transcribe(wavClip, { lang: "tr" })).rejects.toBeInstanceOf(UnavailableError);
  });
});

describe("cli arguments", () => {
  const known = ["whisper-turbo", "apple"];
  it("cli: an unknown engine name fails with the known names", () => {
    expect(() => parseBakeoffArgs(["--engines", "whisper-turbo,wisper"], known)).toThrow(/unknown engine "wisper"/);
  });
  it("cli: a non-numeric --limit fails with a message", () => {
    expect(() => parseBakeoffArgs(["--limit", "ten"], known)).toThrow(/--limit must be a whole number/);
  });
  it("cli: the '--' pnpm passes through is ignored", () => {
    expect(parseBakeoffArgs(["--", "--limit", "3"], known)).toEqual({ limit: 3 });
  });
  it("cli: --limit 0 and an empty --engines list fail with a clear message", () => {
    expect(() => parseBakeoffArgs(["--limit", "0"], known)).toThrow(/at least 1/);
    expect(() => parseBakeoffArgs(["--engines", ","], known)).toThrow(/at least one engine/);
  });
  it("cli: a good command line parses and an unknown flag is refused", () => {
    expect(parseBakeoffArgs(["--engines", "apple", "--limit", "5", "--category", "short"], known)).toEqual({ engines: ["apple"], limit: 5, category: "short" });
    expect(() => parseBakeoffArgs(["--bogus"], known)).toThrow();
  });
});
