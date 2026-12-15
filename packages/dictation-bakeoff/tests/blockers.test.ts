import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_VOCABULARY_FILE } from "../src/paths.ts";
import { parseDictateTest } from "../src/runners/apple.ts";
import { whisperRunner } from "../src/runners/whisper.ts";
import { loadScript } from "../src/script.ts";
import { loadVocabulary, sharedVocabulary } from "../src/vocabulary.ts";

const FROZEN_VOCABULARY_SHA256 = "67ba276ae62a7fbcaef71b57577e249f9368548823e2f5d133a101f86f2b79e5";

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
  it("vocabulary file: frozen, so it cannot be tuned after recording starts without a visible change", () => {
    const hash = createHash("sha256").update(readFileSync(DEFAULT_VOCABULARY_FILE)).digest("hex");
    expect(hash).toBe(FROZEN_VOCABULARY_SHA256);
  });
  it("vocabulary: the file is in the interleaved order, and the prefix of any length is a mix of sources", async () => {
    const vocab = await loadVocabulary(DEFAULT_VOCABULARY_FILE);
    expect(vocab.slice(0, 10).map((t) => t.source)).toEqual(["terms", "repo", "terms", "person", "repo", "terms", "branch", "repo", "terms", "pr"]);
  });
  it("vocabulary: priorities follow the source-type rule and never the script", async () => {
    const rule = { terms: 100, repo: 80, person: 70, branch: 60, pr: 40 } as Record<string, number>;
    for (const t of await loadVocabulary(DEFAULT_VOCABULARY_FILE)) expect(t.priority, t.term).toBe(rule[t.source]);
  });
  it("vocabulary: about 150 terms, answers are a minority of the shared top 100", async () => {
    const vocab = await loadVocabulary(DEFAULT_VOCABULARY_FILE);
    const answers = new Set((await loadScript()).sentences.flatMap((s) => s.terms));
    expect(vocab.length).toBeGreaterThanOrEqual(140);
    expect(sharedVocabulary(vocab).filter((t) => answers.has(t.term)).length).toBeLessThanOrEqual(35);
  });
});

describe("blocker 2: apple runner reads the helper's real output", () => {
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
