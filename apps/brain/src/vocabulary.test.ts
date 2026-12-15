import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { readVocabulary, VocabularySchema } from "@assistant/voice";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  assemble,
  cleanTerm,
  generateVocabulary,
  ghPrTitles,
  kaguosPeopleNames,
  listRepos,
  MAX_TERMS,
  prTitleWords,
  refreshVocabulary,
  spokenForm,
  vocabularyCheck,
  writeVocabularyFile,
  type VocabularyInputs,
} from "./vocabulary.js";

let root: string;
let reposDir: string;
let termsFile: string;
const NOW = new Date("2026-12-15T10:00:00.000Z");

async function makeRepo(name: string, branch = "main"): Promise<void> {
  const dir = path.join(reposDir, name);
  await mkdir(path.join(dir, ".git"), { recursive: true });
  await writeFile(path.join(dir, ".git", "HEAD"), `ref: refs/heads/${branch}\n`);
}

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "vocab-brain-"));
  reposDir = path.join(root, "repos");
  await mkdir(reposDir);
  await makeRepo("TouchPadel", "lane/voice");
  await makeRepo("kagu-os", "main");
  await makeRepo("mufasaSystem", "feat/x");
  await mkdir(path.join(reposDir, "majed-assistant-review"));
  await writeFile(path.join(reposDir, "majed-assistant-review", ".git"), "gitdir: /elsewhere\n");
  await mkdir(path.join(reposDir, "kagu-os-worktrees", "a"), { recursive: true });
  await mkdir(path.join(reposDir, ".hidden", ".git"), { recursive: true });
  await makeRepo("old-site.bak");
  await makeRepo("site-backup");
  await makeRepo("TouchPadel copy");
  await writeFile(path.join(reposDir, "a-file.txt"), "x");
  termsFile = path.join(root, "terms.json");
  await writeFile(termsFile, JSON.stringify({ terms: [{ term: "Kagu OS", means: "the app", heardAs: ["cargo OS", "kaguos"] }] }));
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

const inputs = (over: Partial<VocabularyInputs> = {}): VocabularyInputs => ({
  termsFile,
  reposDir,
  listPrTitles: async () => ["feat: add TouchPadel booking-flow"],
  listPeople: async () => ["Parsa Mansouri"],
  now: () => NOW,
  ...over,
});

describe("vocabulary spoken forms", () => {
  it.each([
    ["TouchPadel", "touch padel"],
    ["kagu-os", "kagu os"],
    ["lane/voice", "lane slash voice"],
    ["mufasaSystem", "mufasa system"],
    ["sabrina-tourism", "sabrina tourism"],
    ["Kagu OS", "kagu os"],
    ["HTTPServer", "http server"],
    ["v2.1", "v 2 point 1"],
    ["next.js", "next dot js"],
    ["snake_case_name", "snake case name"],
    ["KAGU", "kagu"],
  ])("vocabulary spoken form: %s is said as %s", (term, spoken) => {
    expect(spokenForm(term)).toBe(spoken);
  });
});

describe("vocabulary sanitising", () => {
  it("vocabulary sanitising: control characters and newlines are stripped, not kept", () => {
    expect(cleanTerm("Touch\u0000Pa\ndel")).toBe("Touch Pa del");
    expect(cleanTerm("a\u202Eb c")).toBe("a b c");
  });
  it("vocabulary sanitising: a term over 60 characters is dropped", () => {
    expect(cleanTerm("a".repeat(61))).toBeUndefined();
    expect(cleanTerm("a".repeat(60))).toBe("a".repeat(60));
  });
  it("vocabulary sanitising: emails, urls and punctuation-heavy text are dropped", () => {
    for (const bad of ["x@y.z", "https://evil.example/x", "rm -rf /; ls", "<script>", "hello, world!", "one two three four five"]) {
      expect(cleanTerm(bad), bad).toBeUndefined();
    }
  });
  it("vocabulary sanitising: names with accents and apostrophes survive", () => {
    expect(cleanTerm("Meleğim")).toBe("Meleğim");
    expect(cleanTerm("O'Brien")).toBe("O'Brien");
  });
  it("vocabulary pr words: only distinctive single words come out of a title", () => {
    expect(prTitleWords("feat(voice): add TouchPadel booking-flow and fix the thing")).toEqual(["TouchPadel", "booking-flow"]);
  });
  it("vocabulary pr words: at most 5 words come out of one title", () => {
    expect(prTitleWords("x aaaB bbbC cccD dddE eeeF fffG gggH").length).toBe(5);
  });
});

describe("vocabulary repos", () => {
  it("vocabulary: a worktree folder is not listed as a repo", async () => {
    const names = (await listRepos(reposDir)).map((r) => r.name);
    expect(names).not.toContain("majed-assistant-review");
  });
  it("vocabulary: dot folders, backups, worktree containers and plain files are not listed", async () => {
    const names = (await listRepos(reposDir)).map((r) => r.name);
    expect(names.sort()).toEqual(["TouchPadel", "kagu-os", "mufasaSystem"].sort());
  });
  it("vocabulary: the current branch is read from .git/HEAD, and main is not a term", async () => {
    const repos = await listRepos(reposDir);
    expect(repos.find((r) => r.name === "TouchPadel")?.branch).toBe("lane/voice");
    expect(repos.find((r) => r.name === "kagu-os")?.branch).toBeUndefined();
  });
});

describe("vocabulary generator", () => {
  it("vocabulary generator: writes a schema-valid file from fakes, sorted by priority", async () => {
    const { vocabulary, sources } = await generateVocabulary(inputs());
    expect(VocabularySchema.safeParse(vocabulary).success).toBe(true);
    const priorities = vocabulary.terms.map((t) => t.priority);
    expect(priorities).toEqual([...priorities].sort((a, b) => b - a));
    expect(vocabulary.generatedAt).toBe(NOW.toISOString());
    expect(Object.values(sources).every((s) => s.status === "ok")).toBe(true);
    const by = (t: string) => vocabulary.terms.find((x) => x.term === t);
    expect(by("Kagu OS")).toMatchObject({ source: "terms", priority: 100, spoken: ["kagu os"], heardAs: ["cargo OS", "kaguos"] });
    expect(by("TouchPadel")).toMatchObject({ source: "repo", priority: 80, spoken: ["touch padel"] });
    expect(by("Parsa Mansouri")).toMatchObject({ source: "person", priority: 70 });
    expect(by("lane/voice")).toMatchObject({ source: "branch", priority: 60, spoken: ["lane slash voice"] });
    expect(by("booking-flow")).toMatchObject({ source: "pr", priority: 40 });
  });
  it("vocabulary generator: a duplicate keeps the highest priority, ignoring case", () => {
    const v = assemble(
      [
        { term: "touchpadel", heardAs: [], source: "pr", priority: 40 },
        { term: "TouchPadel", heardAs: ["touch paddle"], source: "repo", priority: 80 },
        { term: "TOUCHPADEL", heardAs: [], source: "branch", priority: 60 },
      ],
      NOW,
    );
    expect(v.terms).toHaveLength(1);
    expect(v.terms[0]).toMatchObject({ term: "TouchPadel", priority: 80, heardAs: ["touch paddle"] });
  });
  it("vocabulary generator: the file never holds more than the cap", () => {
    const many = Array.from({ length: MAX_TERMS + 100 }, (_, i) => ({ term: `term${i}x`, heardAs: [], source: "repo" as const, priority: 80 }));
    expect(assemble(many, NOW).terms).toHaveLength(MAX_TERMS);
  });
  it("vocabulary generator: gh failing skips prs, and the file is still written", async () => {
    const { vocabulary, sources } = await generateVocabulary(inputs({ listPrTitles: async () => Promise.reject(new Error("no network")) }));
    expect(sources.prs).toMatchObject({ status: "skipped", count: 0 });
    expect(vocabulary.terms.some((t) => t.term === "TouchPadel")).toBe(true);
  });
  it("vocabulary generator: Kagu OS failing skips people, and the file is still written", async () => {
    const { vocabulary, sources } = await generateVocabulary(inputs({ listPeople: async () => Promise.reject(new Error("401")) }));
    expect(sources.people.status).toBe("skipped");
    expect(vocabulary.terms.some((t) => t.source === "person")).toBe(false);
    expect(vocabulary.terms.length).toBeGreaterThan(0);
  });
  it("vocabulary generator: a missing repos folder skips repos and branches with a code", async () => {
    const { sources } = await generateVocabulary(inputs({ reposDir: path.join(root, "nope") }));
    expect(sources.repos).toMatchObject({ status: "skipped", code: "ENOENT" });
    expect(sources.branches.count).toBe(0);
  });
  it("vocabulary generator: a broken terms.json skips terms and the rest is still written", async () => {
    const bad = path.join(root, "bad-terms.json");
    await writeFile(bad, "{nope");
    const { vocabulary, sources } = await generateVocabulary(inputs({ termsFile: bad }));
    expect(sources.terms.status).toBe("skipped");
    expect(vocabulary.terms.some((t) => t.term === "TouchPadel")).toBe(true);
  });
});

describe("vocabulary file", () => {
  it("vocabulary file: refresh writes vocabulary.json that readVocabulary accepts, and leaves no temp file", async () => {
    const dataDir = path.join(root, "data");
    const logs: Array<{ message: string; meta?: unknown }> = [];
    const log = { debug() {}, info: (message: string, meta?: Record<string, unknown>) => logs.push({ message, meta }), warn: (message: string, meta?: Record<string, unknown>) => logs.push({ message, meta }), error() {} };
    await refreshVocabulary(inputs(), dataDir, log);
    const v = await readVocabulary(path.join(dataDir, "vocabulary.json"));
    expect(v.terms.length).toBeGreaterThan(3);
    expect(await readdir(dataDir)).toEqual(["vocabulary.json"]);
    // privacy: the log line holds counts and codes, never a term
    expect(JSON.stringify(logs)).not.toMatch(/TouchPadel|Parsa|booking/);
  });
  it("vocabulary file: a failing write is logged by code and never throws", async () => {
    const blocker = path.join(root, "blocker");
    await writeFile(blocker, "x");
    const logs: string[] = [];
    const log = { debug() {}, info() {}, warn: (m: string) => logs.push(m), error() {} };
    await expect(refreshVocabulary(inputs(), path.join(blocker, "sub"), log)).resolves.toBeUndefined();
    expect(logs[0]).toContain("refresh failed");
  });
});

describe("vocabulary sources", () => {
  it("vocabulary gh: parses open PR titles from gh's json", async () => {
    const titles = await ghPrTitles(async () => JSON.stringify([{ title: "one" }, { title: "two" }]))();
    expect(titles).toEqual(["one", "two"]);
  });
  it("vocabulary gh: json in the wrong shape is rejected", async () => {
    await expect(ghPrTitles(async () => JSON.stringify({ nope: 1 }))()).rejects.toThrow("GH_BAD_SHAPE");
  });
  it("vocabulary gh: a missing gh binary is reported as NO_GH", async () => {
    const run = async () => Promise.reject(Object.assign(new Error("x"), { code: "ENOENT" }));
    await expect(ghPrTitles(run)()).rejects.toThrow("NO_GH");
  });
  it("vocabulary kagu os: asks only for id and full_name, as Majed's token and the anon key", async () => {
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    const fake = (async (url: string, init: RequestInit) => {
      calls.push({ url, headers: init.headers as Record<string, string> });
      return new Response(JSON.stringify([{ id: "1", full_name: "Parsa Mansouri" }, { id: "2", full_name: null }]), { status: 200 });
    }) as unknown as typeof fetch;
    const names = await kaguosPeopleNames({
      supabase: { url: "https://x.supabase.co", anonKey: "anon-key" },
      kaguos: { accessToken: async () => "majed-token" },
      fetch: fake,
    })();
    expect(names).toEqual(["Parsa Mansouri"]);
    const url = new URL(calls[0]!.url);
    expect(url.pathname).toBe("/rest/v1/profiles");
    expect(url.searchParams.get("select")).toBe("id,full_name");
    expect(calls[0]!.headers["authorization"]).toBe("Bearer majed-token");
    expect(calls[0]!.headers["apikey"]).toBe("anon-key");
  });
  it("vocabulary kagu os: not configured, a 401 and a bad shape each throw a code", async () => {
    const base = { kaguos: { accessToken: async () => "t" } };
    const supabase = { url: "https://x.supabase.co", anonKey: "a" };
    await expect(kaguosPeopleNames({ ...base, supabase: undefined, fetch })()).rejects.toThrow("NOT_CONFIGURED");
    const f401 = (async () => new Response("no", { status: 401 })) as unknown as typeof fetch;
    await expect(kaguosPeopleNames({ ...base, supabase, fetch: f401 })()).rejects.toThrow("KAGUOS_HTTP_401");
    const fBad = (async () => new Response(JSON.stringify({ a: 1 }), { status: 200 })) as unknown as typeof fetch;
    await expect(kaguosPeopleNames({ ...base, supabase, fetch: fBad })()).rejects.toThrow("KAGUOS_BAD_SHAPE");
  });
});

describe("vocabulary doctor line", () => {
  const sample = (generatedAt: string) => JSON.stringify({ version: 1, generatedAt, terms: [{ term: "Kagu", spoken: ["kagu"], heardAs: [], source: "terms", priority: 100 }] });

  it("vocabulary doctor: ok with the term count and age for a fresh valid file", async () => {
    const file = path.join(root, "fresh.json");
    await writeFile(file, sample(new Date(NOW.getTime() - 10 * 60_000).toISOString()));
    const r = await vocabularyCheck(file, () => NOW).run();
    expect(r.status).toBe("ok");
    expect(r.detail).toContain("1 terms");
    expect(r.detail).toContain("10 min");
  });
  it("vocabulary doctor: warns with a fix when the file is missing", async () => {
    const r = await vocabularyCheck(path.join(root, "absent.json"), () => NOW).run();
    expect(r.status).toBe("skip");
    expect(r.detail).toMatch(/^WARNING/);
    expect(r.fix).toBeTruthy();
  });
  it("vocabulary doctor: warns when the file is older than 2 hours", async () => {
    const file = path.join(root, "stale.json");
    await writeFile(file, sample(new Date(NOW.getTime() - 3 * 3_600_000).toISOString()));
    await utimes(file, NOW, NOW);
    const r = await vocabularyCheck(file, () => NOW).run();
    expect(r.status).toBe("skip");
    expect(r.detail).toContain("3 h old");
  });
  it("vocabulary doctor: warns when the file is not valid", async () => {
    const file = path.join(root, "broken.json");
    await writeFile(file, "{nope");
    const r = await vocabularyCheck(file, () => NOW).run();
    expect(r.status).toBe("skip");
    expect(r.fix).toBeTruthy();
  });
});

describe("vocabulary atomic write", () => {
  it("vocabulary file: writeVocabularyFile replaces an existing file whole", async () => {
    const file = path.join(root, "replace.json");
    await writeFile(file, "old");
    const { vocabulary } = await generateVocabulary(inputs());
    await writeVocabularyFile(file, vocabulary);
    expect((await readVocabulary(file)).terms.length).toBe(vocabulary.terms.length);
  });
});
