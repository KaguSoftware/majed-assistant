import { mkdir, mkdtemp, readdir, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { readVocabulary, topTerms, VocabularySchema, whisperPrompt } from "@assistant/voice";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { NotSignedInError } from "./host.js";
import {
  assemble,
  cleanTerm,
  generateVocabulary,
  ghPrTitles,
  kaguosPeopleNames,
  listRepos,
  MAX_TERMS,
  personName,
  prTitleWords,
  startVocabularyRefresh,
  refreshVocabulary,
  removeStaleTemps,
  vocabularyRefreshing,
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
  await mkdir(path.join(reposDir, "TouchPadel", ".git", "worktrees", "wt1"), { recursive: true });
  await writeFile(path.join(reposDir, "TouchPadel", ".git", "worktrees", "wt1", "HEAD"), "ref: refs/heads/lane/dictation\n");
  await writeFile(path.join(reposDir, "TouchPadel", ".git", "config"), '[remote "origin"]\n\turl = git@github.com:KaguSoftware/TouchPadel.git\n');
  await writeFile(path.join(reposDir, "mufasaSystem", ".git", "config"), '[remote "origin"]\n\turl = https://github.com/majed/mufasaSystem.git\n');
  await mkdir(path.join(reposDir, "plain-folder"));
  await mkdir(path.join(reposDir, "ProjectNoGit"));
  await writeFile(path.join(reposDir, "ProjectNoGit", "index.html"), "x");
  await mkdir(path.join(reposDir, "re"));
  await writeFile(path.join(reposDir, "re", "a.txt"), "x");
  await mkdir(path.join(reposDir, "baby"));
  await writeFile(path.join(reposDir, "baby", "a.txt"), "x");
  await mkdir(path.join(reposDir, "checkout-container", "inner", ".git"), { recursive: true });
  await mkdir(path.join(reposDir, "worktree-container", "inner"), { recursive: true });
  await writeFile(path.join(reposDir, "worktree-container", "inner", ".git"), "gitdir: /x\n");
  await makeRepo("ab");
  await mkdir(path.join(reposDir, "construction", "ConstructionOS", ".git"), { recursive: true });
  await mkdir(path.join(reposDir, "construction", "notes-folder"), { recursive: true });
  await mkdir(path.join(reposDir, "construction", "wt-child"), { recursive: true });
  await writeFile(path.join(reposDir, "construction", "wt-child", ".git"), "gitdir: /x\n");
  await mkdir(path.join(reposDir, "edu", "eduways-academy", ".git"), { recursive: true });
  await mkdir(path.join(root, "outside", ".git"), { recursive: true });
  await symlink(path.join(root, "outside"), path.join(reposDir, "linked-repo"));
  await mkdir(path.join(reposDir, "LongHeadRepo", ".git"), { recursive: true });
  await writeFile(path.join(reposDir, "LongHeadRepo", ".git", "HEAD"), `ref: refs/heads/${"a".repeat(50)}${" ".repeat(5000)}b\n`);
  await makeRepo("site-backup-2026-12-08");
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
    ["İstanbul", "istanbul"],
    ["Işık", "işık"],
  ])("vocabulary spoken form: %s is said as %s", (term, spoken) => {
    expect(spokenForm(term)).toBe(spoken);
  });
});

describe("vocabulary sanitising", () => {
  it("vocabulary sanitising: control characters and newlines are stripped, not kept", () => {
    expect(cleanTerm("Touch\u0000Pa\ndel")).toBe("Touch Pa del");
    expect(cleanTerm("a\u202Eb c")).toBe("ab c");
  });
  it("vocabulary sanitising: a zero-width non-joiner is kept, not turned into a space", () => {
    expect(cleanTerm("می\u200Cخواهم")).toBe("می\u200Cخواهم");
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

describe("vocabulary person names", () => {
  it("vocabulary person: a parenthetical note is dropped and the name kept", () => {
    expect(personName("Ayşe (Kagu)")).toBe("Ayşe");
  });
  it("vocabulary person: a name over the word limit keeps its first and last word", () => {
    expect(personName("Maria de la Cruz Santos")).toBe("Maria Santos");
  });
  it("vocabulary person: digits, slashes and punctuation are refused", () => {
    for (const bad of ["Bob2", "a/b", "Bob; DROP", "x@y.z"]) expect(personName(bad), bad).toBeUndefined();
  });
  it("vocabulary person: a hyphen and an apostrophe are fine", () => {
    expect(personName("Anne-Marie O'Brien")).toBe("Anne-Marie O'Brien");
  });
});

describe("vocabulary repos", () => {
  it("vocabulary: a worktree folder is not listed as a repo", async () => {
    const names = (await listRepos(reposDir)).map((r) => r.name);
    expect(names).not.toContain("majed-assistant-review");
  });
  it("vocabulary: dot folders, backups, empty folders, checkout containers, short names and plain files are not listed", async () => {
    const names = (await listRepos(reposDir)).map((r) => r.name);
    expect(names.sort()).toEqual(["ConstructionOS", "LongHeadRepo", "ProjectNoGit", "TouchPadel", "eduways-academy", "inner", "kagu-os", "mufasaSystem"].sort());
  });
  it("vocabulary: a non-empty folder with no .git is a project term and a git repo ranks from 80", async () => {
    const { vocabulary } = await generateVocabulary(inputs());
    expect(vocabulary.terms.find((t) => t.term === "ProjectNoGit")).toMatchObject({ source: "repo" });
    expect(vocabulary.terms.find((t) => t.term === "ProjectNoGit")!.priority).toBeGreaterThanOrEqual(50);
    expect(vocabulary.terms.find((t) => t.term === "TouchPadel")!.priority).toBeGreaterThanOrEqual(80);
  });
  it("vocabulary: re, baby, an empty folder and a checkout container are not terms", async () => {
    const { vocabulary } = await generateVocabulary(inputs());
    const terms = vocabulary.terms.map((t) => t.term);
    for (const bad of ["re", "baby", "plain-folder", "checkout-container", "worktree-container", "construction", "edu", "wt-child", "notes-folder", "linked-repo"]) expect(terms, bad).not.toContain(bad);
  });
  it("vocabulary: repos one level inside a container folder are listed at priority 80 and the container's name is not", async () => {
    const { vocabulary } = await generateVocabulary(inputs());
    expect(vocabulary.terms.find((t) => t.term === "ConstructionOS")).toMatchObject({ source: "repo" });
    expect(vocabulary.terms.find((t) => t.term === "ConstructionOS")!.priority).toBeGreaterThanOrEqual(80);
    expect(vocabulary.terms.find((t) => t.term === "eduways-academy")!.priority).toBeGreaterThanOrEqual(80);
  });
  it("vocabulary: at most 20 repos are taken from one container", async () => {
    const dir = path.join(root, "big-container");
    for (let i = 0; i < 30; i++) await mkdir(path.join(dir, "box", `repo-${String(i).padStart(2, "0")}`, ".git"), { recursive: true });
    expect(await listRepos(dir)).toHaveLength(20);
  });
  it("vocabulary: at most 200 entries are read in a folder", async () => {
    const dir = path.join(root, "many");
    for (let i = 0; i < 230; i++) await mkdir(path.join(dir, `repo-${String(i).padStart(3, "0")}`, ".git"), { recursive: true });
    expect(await listRepos(dir)).toHaveLength(200);
  });
  it("vocabulary: a symlinked folder is not followed, even to a repo", async () => {
    expect((await listRepos(reposDir)).map((r) => r.name)).not.toContain("linked-repo");
  });
  it("vocabulary: a HEAD file is read only up to 1 KB", async () => {
    const repo = (await listRepos(reposDir)).find((r) => r.name === "LongHeadRepo");
    expect(repo?.branches).toEqual(["a".repeat(50)]);
  });
  it("vocabulary: a git repo and a non-git folder with the same spoken form dedupe to the priority-80 entry", () => {
    const v = assemble(
      [
        { term: "touch-padel", heardAs: [], source: "repo", priority: 50 },
        { term: "TouchPadel", heardAs: [], source: "repo", priority: 80 },
      ],
      NOW,
    );
    expect(v.terms).toEqual([expect.objectContaining({ term: "TouchPadel", priority: 80 })]);
  });
  it("vocabulary: a dated backup folder is not listed as a repo", async () => {
    expect((await listRepos(reposDir)).map((r) => r.name)).not.toContain("site-backup-2026-12-08");
  });
  it("vocabulary: the current branch and each worktree's branch are read, and main is not a term", async () => {
    const repos = await listRepos(reposDir);
    expect(repos.find((r) => r.name === "TouchPadel")?.branches.sort()).toEqual(["lane/dictation", "lane/voice"]);
    expect(repos.find((r) => r.name === "kagu-os")?.branches).toEqual([]);
  });
  it("vocabulary: GitHub owners are read from .git/config for ssh and https remotes", async () => {
    const repos = await listRepos(reposDir);
    expect(repos.find((r) => r.name === "TouchPadel")?.owners).toEqual(["KaguSoftware"]);
    expect(repos.find((r) => r.name === "mufasaSystem")?.owners).toEqual(["majed"]);
  });
  it("vocabulary: a worktree's branch becomes a branch term but its folder never becomes a repo term", async () => {
    const { vocabulary } = await generateVocabulary(inputs());
    expect(vocabulary.terms.find((t) => t.term === "lane/dictation")?.source).toBe("branch");
    expect(vocabulary.terms.some((t) => t.term === "wt1")).toBe(false);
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
    expect(by("TouchPadel")).toMatchObject({ source: "repo", spoken: ["touch padel"] });
    expect(by("TouchPadel")!.priority).toBeGreaterThanOrEqual(80);
    expect(by("Parsa Mansouri")).toMatchObject({ source: "person", priority: 70 });
    expect(by("lane/voice")).toMatchObject({ source: "branch", spoken: ["lane slash voice"] });
    expect(by("lane/voice")!.priority).toBeGreaterThanOrEqual(60);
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
  it("vocabulary generator: gh is asked for the owners found in the repos' git remotes", async () => {
    let asked: string[] = [];
    await generateVocabulary(inputs({ listPrTitles: async (owners) => ((asked = owners), []) }));
    expect(asked.sort()).toEqual(["KaguSoftware", "majed"]);
  });
  it("vocabulary generator: with no owners found, prs is skipped with NO_OWNERS", async () => {
    const empty = path.join(root, "no-remotes");
    await mkdir(path.join(empty, "solo", ".git"), { recursive: true });
    const { sources } = await generateVocabulary(inputs({ reposDir: empty }));
    expect(sources.prs).toMatchObject({ status: "skipped", code: "NO_OWNERS" });
  });
  it("vocabulary generator: Kagu OS and kagu-os are one term with merged mishearings", () => {
    const v = assemble(
      [
        { term: "kagu-os", heardAs: ["cargo os"], source: "repo", priority: 80 },
        { term: "Kagu OS", heardAs: ["kaguos"], source: "terms", priority: 100 },
      ],
      NOW,
    );
    expect(v.terms).toHaveLength(1);
    expect(v.terms[0]).toMatchObject({ term: "Kagu OS", priority: 100, heardAs: ["kaguos", "cargo os"] });
  });
  it("vocabulary generator: terms are compared after NFC normalisation", () => {
    const v = assemble(
      [
        { term: "Ayşe", heardAs: [], source: "person", priority: 70 },
        { term: "Ays\u0065\u0301", heardAs: [], source: "person", priority: 70 },
        { term: "Ays\u0073\u0327e", heardAs: [], source: "person", priority: 70 },
      ],
      NOW,
    );
    expect(new Set(v.terms.map((t) => t.term)).size).toBe(v.terms.length);
    expect(v.terms.filter((t) => t.term === "Ayşe")).toHaveLength(1);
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
  it("vocabulary generator: a missing repos folder skips repos with its code and leaves no branches", async () => {
    const { sources } = await generateVocabulary(inputs({ reposDir: path.join(root, "nope") }));
    expect(sources.repos).toMatchObject({ status: "skipped", code: "ENOENT" });
    expect(sources.branches).toEqual({ status: "ok", count: 0 });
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
  const ghFake = (over: { prs?: unknown; orgs?: string[]; calls?: string[][] } = {}) =>
    async (_bin: string, args: string[]): Promise<string> => {
      over.calls?.push(args);
      if (args[1] === "user") return JSON.stringify({ login: "a" });
      if (args[1] === "user/orgs") return JSON.stringify((over.orgs ?? []).map((login) => ({ login })));
      return JSON.stringify(over.prs ?? []);
    };
  it("vocabulary gh: parses open PR titles of my own from gh's json", async () => {
    const prs = [{ title: "one", author: { login: "a" } }, { title: "two", author: { login: "A" } }];
    expect(await ghPrTitles({ run: ghFake({ prs }) })(["a"])).toEqual(["one", "two"]);
  });
  it("vocabulary gh: json in the wrong shape is rejected", async () => {
    await expect(ghPrTitles({ run: ghFake({ prs: { nope: 1 } }) })(["a"])).rejects.toThrow("GH_BAD_SHAPE");
  });
  it("vocabulary gh: one --owner per distinct allowed owner, capped at 5, as argv with no shell", async () => {
    const calls: string[][] = [];
    await ghPrTitles({ run: ghFake({ calls, orgs: ["b", "c", "d", "e", "f", "g"] }) })(["a", "b", "c", "d", "e", "f", "g", "bad owner;rm"]);
    const search = calls.find((c) => c[0] === "search")!;
    expect(search).toEqual(["search", "prs", "--owner", "a", "--owner", "b", "--owner", "c", "--owner", "d", "--owner", "e", "--state", "open", "--json", "title,author", "--limit", "30"]);
  });
  it("vocabulary gh: a missing gh binary is reported as NO_GH", async () => {
    const run = async () => Promise.reject(Object.assign(new Error("x"), { code: "ENOENT" }));
    await expect(ghPrTitles({ run })(["a"])).rejects.toThrow("NO_GH");
  });
  const jwt = (role: string) => `h.${Buffer.from(JSON.stringify({ role, sub: "11111111-1111-4111-8111-111111111111" })).toString("base64url")}.s`;
  const supabase = { url: "https://x.supabase.co", anonKey: jwt("anon") };
  const okFetch = (calls: Array<{ url: string; headers: Record<string, string> }> = []) =>
    (async (url: string, init: RequestInit) => {
      calls.push({ url, headers: init.headers as Record<string, string> });
      return new Response(JSON.stringify([{ id: "1", full_name: "Parsa Mansouri" }, { id: "2", full_name: null }]), { status: 200 });
    }) as unknown as typeof fetch;

  it("vocabulary kagu os: asks for exactly id and full_name, limit 500, kind=member, as Majed's token and the anon key", async () => {
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    const token = jwt("authenticated");
    const names = await kaguosPeopleNames({ supabase, kaguos: { accessToken: async () => token }, fetch: okFetch(calls) })();
    expect(names).toEqual(["Parsa Mansouri"]);
    const url = new URL(calls[0]!.url);
    expect(url.pathname).toBe("/rest/v1/profiles");
    expect([...url.searchParams.entries()].sort()).toEqual([["kind", "eq.member"], ["limit", "500"], ["select", "id,full_name"]]);
    expect(calls[0]!.headers["authorization"]).toBe(`Bearer ${token}`);
    expect(calls[0]!.headers["apikey"]).toBe(supabase.anonKey);
  });
  it("vocabulary kagu os: not configured, a 401 and a bad shape each throw a code", async () => {
    const base = { kaguos: { accessToken: async () => jwt("authenticated") } };
    await expect(kaguosPeopleNames({ ...base, supabase: undefined, fetch })()).rejects.toThrow("NOT_CONFIGURED");
    const f401 = (async () => new Response("no", { status: 401 })) as unknown as typeof fetch;
    await expect(kaguosPeopleNames({ ...base, supabase, fetch: f401 })()).rejects.toThrow("KAGUOS_HTTP_401");
    const fBad = (async () => new Response(JSON.stringify({ a: 1 }), { status: 200 })) as unknown as typeof fetch;
    await expect(kaguosPeopleNames({ ...base, supabase, fetch: fBad })()).rejects.toThrow("KAGUOS_BAD_SHAPE");
  });
  it("vocabulary kagu os: a service-role key or token is refused with NOT_ALLOWED and nothing is sent", async () => {
    const calls: unknown[] = [];
    const f = okFetch(calls as never);
    await expect(kaguosPeopleNames({ supabase: { ...supabase, anonKey: jwt("service_role") }, kaguos: { accessToken: async () => jwt("authenticated") }, fetch: f })()).rejects.toThrow("NOT_ALLOWED");
    await expect(kaguosPeopleNames({ supabase: { ...supabase, anonKey: "sb_secret_abc" }, kaguos: { accessToken: async () => jwt("authenticated") }, fetch: f })()).rejects.toThrow("NOT_ALLOWED");
    await expect(kaguosPeopleNames({ supabase, kaguos: { accessToken: async () => jwt("service_role") }, fetch: f })()).rejects.toThrow("NOT_ALLOWED");
    await expect(kaguosPeopleNames({ supabase, kaguos: { accessToken: async () => jwt("anon") }, fetch: f })()).rejects.toThrow("NOT_ALLOWED");
    await expect(kaguosPeopleNames({ supabase, kaguos: { accessToken: async () => "not-a-jwt" }, fetch: f })()).rejects.toThrow("NOT_ALLOWED");
    expect(calls).toHaveLength(0);
  });
  it("vocabulary kagu os: a plain http url is refused with NOT_ALLOWED", async () => {
    await expect(kaguosPeopleNames({ supabase: { ...supabase, url: "http://x.supabase.co" }, kaguos: { accessToken: async () => jwt("authenticated") }, fetch: okFetch() })()).rejects.toThrow("NOT_ALLOWED");
  });
  it("vocabulary kagu os: being signed out is reported as NOT_SIGNED_IN", async () => {
    const kaguos = { accessToken: async () => Promise.reject(new NotSignedInError("sign in")) };
    await expect(kaguosPeopleNames({ supabase, kaguos, fetch: okFetch() })()).rejects.toThrow("NOT_SIGNED_IN");
  });
  it("vocabulary kagu os: the timeout aborts the request itself", async () => {
    let seen: AbortSignal | undefined;
    const hanging = ((_url: string, init: RequestInit) =>
      new Promise<Response>((_, reject) => {
        seen = init.signal as AbortSignal;
        seen.addEventListener("abort", () => reject(new Error("aborted")));
      })) as unknown as typeof fetch;
    await expect(kaguosPeopleNames({ supabase, kaguos: { accessToken: async () => jwt("authenticated") }, fetch: hanging, timeoutMs: 20 })()).rejects.toThrow("TIMEOUT");
    expect(seen?.aborted).toBe(true);
  });
  it("vocabulary kagu os: a token that never arrives times out with TIMEOUT", async () => {
    const kaguos = { accessToken: () => new Promise<string>(() => {}) };
    await expect(kaguosPeopleNames({ supabase, kaguos, fetch: okFetch(), timeoutMs: 20 })()).rejects.toThrow("TIMEOUT");
  });
});

describe("vocabulary refresh schedule", () => {
  const log = { debug() {}, info() {}, warn() {}, error() {} };
  // Only the interval and the clock are fake: the file reads and writes inside a refresh are real.
  const fake = () => vi.useFakeTimers({ now: NOW, toFake: ["setInterval", "clearInterval", "Date"] });
  afterEach(async () => {
    vi.useRealTimers();
    await vi.waitFor(() => expect(vocabularyRefreshing()).toBe(false));
  });

  it("vocabulary refresh: refreshes at start, not again before 60 minutes, then again after", async () => {
    fake();
    let calls = 0;
    const refresher = startVocabularyRefresh(inputs({ listPeople: async () => (calls++, []), now: () => new Date() }), path.join(root, "sched1"), log);
    await refresher.ready;
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(31 * 60_000);
    await vi.waitFor(() => expect(calls).toBe(2));
    refresher.stop();
  });
  it("vocabulary refresh: a clock that jumps after sleep triggers a refresh at the next tick", async () => {
    fake();
    let calls = 0;
    const refresher = startVocabularyRefresh(inputs({ listPeople: async () => (calls++, []), now: () => new Date() }), path.join(root, "sched2"), log);
    await refresher.ready;
    vi.setSystemTime(new Date(NOW.getTime() + 5 * 3_600_000));
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await vi.waitFor(() => expect(calls).toBe(2));
    refresher.stop();
  });
  it("vocabulary refresh: two refreshes never overlap, and the doctor does not warn while one runs", async () => {
    fake();
    let calls = 0;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const refresher = startVocabularyRefresh(
      inputs({ now: () => new Date(), listPeople: async () => (calls++, await gate, []) }),
      path.join(root, "sched3"),
      log,
      { maxAgeMs: 0 },
    );
    await vi.waitFor(() => expect(calls).toBe(1));
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(calls).toBe(1);
    expect(vocabularyRefreshing()).toBe(true);
    const r = await vocabularyCheck(path.join(root, "sched3", "vocabulary.json"), () => new Date()).run();
    expect(r.detail).not.toMatch(/WARNING/);
    release();
    await refresher.ready;
    expect(vocabularyRefreshing()).toBe(false);
    refresher.stop();
  });
  it("vocabulary refresh: a write that fails never rejects, and the schedule tries again at the next tick", async () => {
    fake();
    const warnings: unknown[] = [];
    const blocker = path.join(root, "a-file-for-sched4");
    await writeFile(blocker, "x");
    const bad = inputs({ now: () => new Date(), listPeople: async () => Promise.reject(new Error("boom")) });
    const refresher = startVocabularyRefresh(bad, path.join(blocker, "sub"), { ...log, warn: (_m: string, meta?: unknown) => warnings.push(meta) }, { maxAgeMs: 0 });
    await expect(refresher.ready).resolves.toBeUndefined();
    expect(warnings).toEqual([{ code: expect.any(String) }]);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    await vi.waitFor(() => expect(warnings.length).toBeGreaterThanOrEqual(2));
    refresher.stop();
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
    const r = await vocabularyCheck(file, () => NOW).run();
    expect(r.status).toBe("skip");
    expect(r.detail).toContain("3 h old");
  });
  it("vocabulary doctor: a stale file shows 'being refreshed now', not the stale warning, while a refresh runs", async () => {
    const file = path.join(root, "stale-refreshing", "vocabulary.json");
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, sample(new Date(NOW.getTime() - 3 * 3_600_000).toISOString()));
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const running = refreshVocabulary(inputs({ listPeople: async () => (await gate, []) }), path.dirname(file), { debug() {}, info() {}, warn() {}, error() {} });
    await vi.waitFor(() => expect(vocabularyRefreshing()).toBe(true));
    const r = await vocabularyCheck(file, () => NOW).run();
    expect(r.detail).toBe("vocabulary.json is being refreshed now");
    release();
    await running;
  });
  it("vocabulary doctor: warns when the file is not valid", async () => {
    const file = path.join(root, "broken.json");
    await writeFile(file, "{nope");
    const r = await vocabularyCheck(file, () => NOW).run();
    expect(r.status).toBe("fail");
    expect(r.fix).toBeTruthy();
  });
  it("vocabulary doctor: a stat error other than a missing file is named, not called missing", async () => {
    const blocker = path.join(root, "a-file");
    await writeFile(blocker, "x");
    const r = await vocabularyCheck(path.join(blocker, "vocabulary.json"), () => NOW).run();
    expect(r.status).toBe("fail");
    expect(r.detail).toContain("ENOTDIR");
  });
});

describe("vocabulary stale temp files", () => {
  it("vocabulary file: temp files over 10 minutes old are removed at start, newer ones and other files stay", async () => {
    const dir = path.join(root, "temps");
    await mkdir(dir, { recursive: true });
    const old = path.join(dir, "vocabulary.json.111.tmp");
    const fresh = path.join(dir, "vocabulary.json.222.tmp");
    const other = path.join(dir, "other.tmp");
    for (const f of [old, fresh, other]) await writeFile(f, "x");
    await utimes(old, new Date(Date.now() - 3_600_000), new Date(Date.now() - 3_600_000));
    await removeStaleTemps(dir, new Date());
    expect((await readdir(dir)).sort()).toEqual(["other.tmp", "vocabulary.json.222.tmp"]);
  });
  it("vocabulary file: starting the refresher removes a stale temp file", async () => {
    const dir = path.join(root, "temps2");
    await mkdir(dir, { recursive: true });
    const old = path.join(dir, "vocabulary.json.333.tmp");
    await writeFile(old, "x");
    await utimes(old, new Date(Date.now() - 3_600_000), new Date(Date.now() - 3_600_000));
    const refresher = startVocabularyRefresh(inputs({ now: () => new Date() }), dir, { debug() {}, info() {}, warn() {}, error() {} });
    await refresher.ready;
    refresher.stop();
    expect(await readdir(dir)).toEqual(["vocabulary.json"]);
  });
});

describe("vocabulary atomic write", () => {
  it("vocabulary file: when the rename fails the temp file is removed and the error is thrown", async () => {
    const dir = path.join(root, "rename-fail");
    await mkdir(path.join(dir, "vocabulary.json", "occupied"), { recursive: true });
    const { vocabulary } = await generateVocabulary(inputs());
    await expect(writeVocabularyFile(path.join(dir, "vocabulary.json"), vocabulary)).rejects.toThrow();
    expect(await readdir(dir)).toEqual(["vocabulary.json"]);
  });
  it("vocabulary file: writeVocabularyFile replaces an existing file whole", async () => {
    const file = path.join(root, "replace.json");
    await writeFile(file, "old");
    const { vocabulary } = await generateVocabulary(inputs());
    await writeVocabularyFile(file, vocabulary);
    expect((await readVocabulary(file)).terms.length).toBe(vocabulary.terms.length);
  });
});

describe("vocabulary ranking by recent use", () => {
  let dir: string;
  const day = 86_400_000;
  async function repoTouched(name: string, ageDays: number, branch?: string, folder = dir): Promise<void> {
    const git = path.join(folder, name, ".git");
    await mkdir(git, { recursive: true });
    await writeFile(path.join(git, "HEAD"), `ref: refs/heads/${branch ?? "main"}\n`);
    const when = new Date(Date.now() - ageDays * day);
    await utimes(path.join(git, "HEAD"), when, when);
  }
  beforeAll(async () => {
    dir = path.join(root, "ranked");
    await mkdir(dir, { recursive: true });
    await repoTouched("aaa-first", 200);
    await repoTouched("zzz-new", 1);
    for (let i = 0; i < 14; i++) await repoTouched(`mid-${String(i).padStart(2, "0")}-repo`, 10 + i, `feat/b${String(i).padStart(2, "0")}-work`);
  });
  const ranked = (over: Partial<VocabularyInputs> = {}) => generateVocabulary(inputs({ reposDir: dir, termsFile: "/nonexistent/terms.json", listPrTitles: async () => [], listPeople: async () => [], ...over }));

  it("vocabulary ranking: a repo touched most recently outranks an alphabetically earlier one", async () => {
    const { vocabulary } = await ranked();
    const pri = (t: string) => vocabulary.terms.find((x) => x.term === t)!.priority;
    expect(pri("zzz-new")).toBe(89);
    expect(pri("aaa-first")).toBe(80);
    expect(vocabulary.terms.findIndex((t) => t.term === "zzz-new")).toBeLessThan(vocabulary.terms.findIndex((t) => t.term === "aaa-first"));
  });
  it("vocabulary ranking: the 10 most recent repos get distinct priorities 89 to 80 and the rest 80", async () => {
    const { vocabulary } = await ranked();
    const repos = vocabulary.terms.filter((t) => t.source === "repo");
    const top = repos.slice(0, 10).map((t) => t.priority);
    expect(top).toEqual([89, 88, 87, 86, 85, 84, 83, 82, 81, 80]);
    expect(repos.slice(10).every((t) => t.priority === 80)).toBe(true);
  });
  it("vocabulary ranking: branches are ranked 69 down to 60 by the recency of their HEAD, and stay integers in their band", async () => {
    const { vocabulary } = await ranked();
    const branches = vocabulary.terms.filter((t) => t.source === "branch");
    expect(branches[0]).toMatchObject({ term: "feat/b00-work", priority: 69 });
    for (const t of vocabulary.terms) {
      expect(Number.isInteger(t.priority)).toBe(true);
      if (t.source === "repo") expect(t.priority).toBeGreaterThanOrEqual(80), expect(t.priority).toBeLessThanOrEqual(89);
      if (t.source === "branch") expect(t.priority).toBeGreaterThanOrEqual(60), expect(t.priority).toBeLessThanOrEqual(69);
    }
  });
  it("vocabulary ranking: the newest of HEAD, index and logs/HEAD counts as the repo's last use", async () => {
    const d = path.join(root, "ranked-index");
    await repoTouched("old-head-new-index", 300, undefined, d);
    await repoTouched("middle-repo", 5, undefined, d);
    const index = path.join(d, "old-head-new-index", ".git", "index");
    await writeFile(index, "x");
    const recent = new Date(Date.now() - day / 2);
    await utimes(index, recent, recent);
    const { vocabulary } = await generateVocabulary(inputs({ reposDir: d, termsFile: "/nonexistent/terms.json", listPrTitles: async () => [], listPeople: async () => [] }));
    expect(vocabulary.terms[0]!.term).toBe("old-head-new-index");
  });
  it("vocabulary ranking: the Whisper prompt from a realistic file ends with the glossary terms, then the most recently used repos", async () => {
    const terms = path.join(root, "ranked-terms.json");
    await writeFile(terms, JSON.stringify({ terms: [{ term: "Kagu OS", means: "app" }, { term: "KAGU", means: "company" }] }));
    const people = Array.from({ length: 24 }, (_, i) => `Person Number${String.fromCharCode(97 + (i % 26))}x`);
    const { vocabulary } = await ranked({ termsFile: terms, listPeople: async () => people });
    const prompt = whisperPrompt(topTerms(vocabulary, 100).map((t) => t.term), { budget: 150 })!;
    expect(prompt.endsWith("mid-00-repo, zzz-new, Kagu OS, KAGU.")).toBe(true);
  });
});

describe("vocabulary ranking of projects with repos, and ties by recency", () => {
  const day = 86_400_000;
  const ago = (days: number) => new Date(Date.now() - days * day);
  async function repoAged(dir: string, name: string, days: number): Promise<void> {
    const git = path.join(dir, name, ".git");
    await mkdir(git, { recursive: true });
    await writeFile(path.join(git, "HEAD"), "ref: refs/heads/main\n");
    await utimes(path.join(git, "HEAD"), ago(days), ago(days));
  }
  async function projectAged(dir: string, name: string, folderDays: number, childDays: number): Promise<void> {
    await mkdir(path.join(dir, name), { recursive: true });
    const child = path.join(dir, name, "notes.txt");
    await writeFile(child, "x");
    await utimes(child, ago(childDays), ago(childDays));
    await utimes(path.join(dir, name), ago(folderDays), ago(folderDays));
  }
  const gen = (dir: string) => generateVocabulary(inputs({ reposDir: dir, termsFile: "/nonexistent/terms.json", listPrTitles: async () => [], listPeople: async () => [] }));

  it("vocabulary ranking: a recently touched project folder outranks an older git repo", async () => {
    const dir = path.join(root, "mixed-1");
    await repoAged(dir, "old-git-repo", 300);
    await projectAged(dir, "RecentProject", 400, 1);
    const { vocabulary } = await gen(dir);
    const pri = (t: string) => vocabulary.terms.find((x) => x.term === t)!.priority;
    expect(pri("RecentProject")).toBe(89);
    expect(pri("RecentProject")).toBeGreaterThan(pri("old-git-repo"));
  });
  it("vocabulary ranking: a project folder outside the 10 most recent stays at 50 and a repo there stays at 80", async () => {
    const dir = path.join(root, "mixed-2");
    for (let i = 0; i < 12; i++) await repoAged(dir, `recent-repo-${String(i).padStart(2, "0")}`, 1 + i);
    await projectAged(dir, "AncientProject", 500, 500);
    await repoAged(dir, "ancient-repo", 600);
    const { vocabulary } = await gen(dir);
    const pri = (t: string) => vocabulary.terms.find((x) => x.term === t)!.priority;
    expect(pri("AncientProject")).toBe(50);
    expect(pri("ancient-repo")).toBe(80);
    for (const t of vocabulary.terms) {
      expect(Number.isInteger(t.priority)).toBe(true);
      expect(t.priority).toBeGreaterThanOrEqual(0);
      expect(t.priority).toBeLessThanOrEqual(100);
    }
  });
  it("vocabulary ranking: a project's last use is the newest of the folder and its direct children, not deeper files", async () => {
    const dir = path.join(root, "mixed-3");
    for (let i = 0; i < 11; i++) await repoAged(dir, `filler-repo-${String(i).padStart(2, "0")}`, 5 + i);
    await projectAged(dir, "DeepProject", 400, 400);
    await mkdir(path.join(dir, "DeepProject", "sub"), { recursive: true });
    await writeFile(path.join(dir, "DeepProject", "sub", "deep.txt"), "x");
    await utimes(path.join(dir, "DeepProject", "sub", "deep.txt"), ago(0), ago(0));
    await utimes(path.join(dir, "DeepProject", "sub"), ago(400), ago(400));
    await utimes(path.join(dir, "DeepProject"), ago(400), ago(400));
    const { vocabulary } = await gen(dir);
    expect(vocabulary.terms.find((t) => t.term === "DeepProject")!.priority).toBe(50);
  });
  it("vocabulary ranking: a .DS_Store created now does not make an old project look used (folder and child dated 2025-01-01)", async () => {
    const dir = path.join(root, "mixed-ds");
    for (let i = 0; i < 12; i++) await repoAged(dir, `recent-repo-${String(i).padStart(2, "0")}`, 1 + i);
    await projectAged(dir, "OldFinderProject", 700, 700);
    const old = new Date("2025-01-01T00:00:00Z");
    await utimes(path.join(dir, "OldFinderProject", "notes.txt"), old, old);
    await utimes(path.join(dir, "OldFinderProject"), old, old);
    await writeFile(path.join(dir, "OldFinderProject", ".DS_Store"), "x");
    const repo = (await listRepos(dir)).find((r) => r.name === "OldFinderProject")!;
    expect(repo.touchedMs).toBe(old.getTime());
    const { vocabulary } = await gen(dir);
    expect(vocabulary.terms.find((t) => t.term === "OldFinderProject")!.priority).toBe(50);
  });
  it("vocabulary ranking: of two repos at 80, the more recent one comes first in the file and in topTerms", async () => {
    const dir = path.join(root, "mixed-4");
    // names run opposite to age: the older repo sorts first alphabetically
    for (let age = 1; age <= 13; age++) await repoAged(dir, `repo-${String(100 - age)}`, age);
    const { vocabulary } = await gen(dir);
    const at80 = vocabulary.terms.filter((t) => t.priority === 80).map((t) => t.term);
    expect(at80).toEqual(["repo-90", "repo-89", "repo-88", "repo-87"]);
    expect(topTerms(vocabulary, 13).at(-1)!.term).toBe("repo-87");
    expect(topTerms(vocabulary, 13).map((t) => t.term).slice(9)).toEqual(at80);
  });
});
