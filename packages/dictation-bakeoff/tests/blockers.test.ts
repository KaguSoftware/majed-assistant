import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_VOCABULARY_FILE } from "../src/paths.ts";
import { parseDictateTest } from "../src/runners/apple.ts";
import { whisperRunner } from "../src/runners/whisper.ts";
import { loadScript } from "../src/script.ts";
import { loadVocabulary } from "../src/vocabulary.ts";

const fixture = (name: string) => readFileSync(join(import.meta.dirname, "fixtures", name), "utf8");

describe("blocker 1: the vocabulary is not the answer list", () => {
  it("whisper +prompt: answer terms are at most 35% of the prompt the runner actually builds", async () => {
    const vocab = (await loadVocabulary(DEFAULT_VOCABULARY_FILE)).slice(0, 100);
    const answers = new Set((await loadScript()).sentences.flatMap((s) => s.terms));
    let args: readonly string[] = [];
    const exec = async (_f: string, a: readonly string[]) => { args = a; return { stdout: "x", stderr: "" }; };
    await whisperRunner({ cli: "w", model: "/m", exec, exists: () => true }, "turbo+prompt").transcribe({ id: "x", path: "/x.wav", durationSeconds: 1 }, { lang: "en", vocabulary: vocab });
    const prompt = args[args.indexOf("--prompt") + 1]!;
    expect(prompt.startsWith("Glossary: ")).toBe(true);
    const listed = prompt.replace(/^Glossary: /, "").replace(/\.$/, "").split(", ");
    const share = listed.filter((t) => answers.has(t)).length / listed.length;
    expect(listed.length).toBeGreaterThan(20);
    expect(share).toBeLessThanOrEqual(0.35);
  });
  it("vocabulary: priorities follow the source-type rule and never the script", async () => {
    const rule = { terms: 100, repo: 80, person: 70, branch: 60, pr: 40 } as Record<string, number>;
    for (const t of await loadVocabulary(DEFAULT_VOCABULARY_FILE)) expect(t.priority, t.term).toBe(rule[t.source]);
  });
  it("vocabulary: about 150 terms, answers are a minority of the shared top 100", async () => {
    const vocab = await loadVocabulary(DEFAULT_VOCABULARY_FILE);
    const answers = new Set((await loadScript()).sentences.flatMap((s) => s.terms));
    expect(vocab.length).toBeGreaterThanOrEqual(140);
    expect(vocab.slice(0, 100).filter((t) => answers.has(t.term)).length).toBeLessThanOrEqual(35);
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
