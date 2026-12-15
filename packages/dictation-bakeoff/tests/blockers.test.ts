import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_VOCABULARY_FILE } from "../src/paths.ts";
import { appleRunner, parseDictateTest } from "../src/runners/apple.ts";
import { whisperRunner } from "../src/runners/whisper.ts";
import { loadScript } from "../src/script.ts";
import { VocabularySchema, loadVocabulary, sharedVocabulary, whisperGlossaryTerms } from "../src/vocabulary.ts";

const FROZEN_SCRIPT_SHA256 = "f7a4eb9e158c238b5f87dfa4d126fe1174f1f07b4d3c40db62749e0910f321ff";
const FROZEN_VOCABULARY_SHA256 = "b41f9db44e30e0cfc594a9cebdf2faabf5fee6bdefa09e1591e536307a224308";

const fixture = (name: string) => readFileSync(join(import.meta.dirname, "fixtures", name), "utf8");

describe("blocker 1: the vocabulary is not the answer list, and one order serves every engine", () => {
  const promptTerms = async () => {
    const vocab = sharedVocabulary(await loadVocabulary(DEFAULT_VOCABULARY_FILE));
    let args: readonly string[] = [];
    const exec = async (_f: string, a: readonly string[]) => { args = a; return { stdout: "x", stderr: "" }; };
    await whisperRunner({ cli: "w", model: "/m", exec, exists: () => true }, "turbo+prompt").transcribe({ id: "x", path: "/x.wav", durationSeconds: 1 }, { lang: "en", vocabulary: vocab });
    const prompt = args[args.indexOf("--prompt") + 1]!;
    expect(prompt.startsWith("Glossary: ")).toBe(true);
    return { vocab, listed: prompt.replace(/^Glossary: /, "").replace(/\.$/, "").split(", ") };
  };
  it("whisper +prompt: the glossary is a fair mix of sources, repo names included, not an alphabetical slice", async () => {
    const { vocab, listed } = await promptTerms();
    const source = new Map(vocab.map((t) => [t.term, t.source]));
    const kinds = new Set(listed.map((t) => source.get(t)));
    expect(listed.filter((t) => source.get(t) === "repo").length).toBeGreaterThanOrEqual(5);
    expect(kinds.size).toBeGreaterThanOrEqual(4);
    const sorted = [...listed].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
    expect(listed).not.toEqual(sorted);
    expect(listed).not.toEqual([...sorted].reverse());
  });
  it("whisper +prompt: answer terms are at most 35% of the prompt, written least important first", async () => {
    const { vocab, listed } = await promptTerms();
    const answers = new Set((await loadScript()).sentences.flatMap((s) => s.terms));
    expect(listed.length).toBeGreaterThan(20);
    expect(listed.filter((t) => answers.has(t)).length / listed.length).toBeLessThanOrEqual(0.35);
    // most important last: the last term is the first of the shared order
    expect(listed.at(-1)).toBe(vocab[0]!.term);
  });
  it("whisper +prompt: the part whisper really keeps (its used set) is a fair mix with repo names and few answers", async () => {
    const vocab = await loadVocabulary(DEFAULT_VOCABULARY_FILE);
    const used = whisperGlossaryTerms(vocab);
    const source = new Map(vocab.map((t) => [t.term, t.source]));
    const answers = new Set((await loadScript()).sentences.flatMap((s) => s.terms));
    expect(used.length).toBeGreaterThan(25);
    expect(used.filter((t) => source.get(t) === "repo").length).toBeGreaterThanOrEqual(5);
    // The first 12 are his own glossary on purpose (they are answers), so the conservative estimate window, the smallest
    // one, holds a larger share of answers than the measured window does.
    expect(used.filter((t) => answers.has(t)).length / used.length).toBeLessThanOrEqual(0.45);
  });
  it("script file: frozen too, so a sentence cannot change after recording starts without a visible change", () => {
    const hash = createHash("sha256").update(readFileSync(join(import.meta.dirname, "..", "script", "script.json"))).digest("hex");
    expect(hash).toBe(FROZEN_SCRIPT_SHA256);
  });
  it("vocabulary file: frozen, so it cannot be tuned after recording starts without a visible change", () => {
    const hash = createHash("sha256").update(readFileSync(DEFAULT_VOCABULARY_FILE)).digest("hex");
    expect(hash).toBe(FROZEN_VOCABULARY_SHA256);
  });
  it("vocabulary: the file is in the interleaved order, and the prefix of any length is a mix of sources", async () => {
    const vocab = await loadVocabulary(DEFAULT_VOCABULARY_FILE);
    expect(vocab.slice(12, 22).map((t) => t.source)).toEqual(["terms", "repo", "terms", "person", "repo", "terms", "branch", "repo", "terms", "pr"]);
  });
  it("vocabulary file: passes the strict contract (spoken forms, ISO date, integer priorities, known sources)", async () => {
    const parsed = VocabularySchema.safeParse(JSON.parse(readFileSync(DEFAULT_VOCABULARY_FILE, "utf8")));
    expect(parsed.success, parsed.success ? "" : parsed.error.issues.slice(0, 3).map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")).toBe(true);
  });
  it("vocabulary file: real spoken forms, and priorities that never rise down the file so every reader keeps the shared order", async () => {
    const terms = JSON.parse(readFileSync(DEFAULT_VOCABULARY_FILE, "utf8")).terms as { term: string; spoken: string[]; priority: number }[];
    const spoken = new Map(terms.map((t) => [t.term, t.spoken]));
    expect(spoken.get("TouchPadel")).toContain("touch padel");
    expect(spoken.get("kagu-os")).toContain("kagu os");
    expect(spoken.get("lane/voice")).toContain("lane slash voice");
    expect(spoken.get("GitHub")).toContain("git hub");
    for (const t of terms) expect(t.spoken.length, t.term).toBeGreaterThan(0);
    for (let i = 1; i < terms.length; i++) expect(terms[i]!.priority, terms[i]!.term).toBeLessThanOrEqual(terms[i - 1]!.priority);
  });
  it("vocabulary: exactly 100 terms, answers are a minority of them", async () => {
    const vocab = await loadVocabulary(DEFAULT_VOCABULARY_FILE);
    const answers = new Set((await loadScript()).sentences.flatMap((s) => s.terms));
    expect(vocab.length).toBe(100);
    expect(sharedVocabulary(vocab).filter((t) => answers.has(t.term)).length).toBeLessThanOrEqual(35);
  });
});

describe("blocker 2: apple runner reads the helper's real output", () => {
  it("apple +strings: a helper that says its vocabulary is 'none (bad_spoken)' fails the run instead of scoring it", async () => {
    const stdout = readFileSync(join(import.meta.dirname, "fixtures", "apple-en-vocabulary-rejected.txt"), "utf8");
    const exec = async () => ({ stdout, stderr: "" });
    await expect(appleRunner({ helper: "/h", exec, exists: () => true }, true).transcribe({ id: "x", path: "/x.wav", durationSeconds: 1 }, { lang: "en", vocabulary: [] })).rejects.toThrow(/did not load the vocabulary.*bad_spoken/);
  });
  it("apple +strings: the helper's 'N terms' line is kept as a note on the row, and plain apple must say vocabulary off", async () => {
    const good = readFileSync(join(import.meta.dirname, "fixtures", "apple-en-vocabulary.txt"), "utf8");
    const plain = readFileSync(join(import.meta.dirname, "fixtures", "apple-en-no-vocabulary.txt"), "utf8");
    const clip = { id: "x", path: "/x.wav", durationSeconds: 1 };
    const withList = await appleRunner({ helper: "/h", exec: async () => ({ stdout: good, stderr: "" }), exists: () => true }, true).transcribe(clip, { lang: "en", vocabulary: [] });
    expect(withList.note).toMatch(/^vocabulary .*: 95 terms$/);
    await expect(appleRunner({ helper: "/h", exec: async () => ({ stdout: good, stderr: "" }), exists: () => true }, false).transcribe(clip, { lang: "en" })).rejects.toThrow(/vocabulary was not off/);
    await expect(appleRunner({ helper: "/h", exec: async () => ({ stdout: plain, stderr: "" }), exists: () => true }, true).transcribe(clip, { lang: "en", vocabulary: [] })).rejects.toThrow(/did not load the vocabulary/);
  });
  it("apple: --no-vocabulary output gives the text: line (what the hotkey would send) and the live seconds", () => {
    expect(parseDictateTest(fixture("apple-en-no-vocabulary.txt"))).toEqual({ kind: "text", text: "Open the portal request for K-OS", seconds: 0.11 });
  });
  it("apple: --vocabulary output gives its text: line and seconds", () => {
    expect(parseDictateTest(fixture("apple-en-vocabulary.txt"))).toEqual({ kind: "text", text: "Open the pull request for Kagu OS", seconds: 0.04 });
  });
  it("apple: a missing language model is reported as such, not as an empty transcript", () => {
    expect(parseDictateTest(fixture("apple-tr-model-missing.txt"))).toEqual({ kind: "missing", reason: "tr-TR model not installed" });
  });
  it("apple: 'asked to say it again' is an empty transcript", () => {
    expect(parseDictateTest(fixture("apple-en-silent.txt"))).toEqual({ kind: "text", text: "", seconds: 0.01 });
  });
});
