/**
 * The vocabulary file: `<dataDir>/vocabulary.json`, the one list of Majed's jargon that every speech engine reads
 * (schema and reader: packages/voice/src/vocabulary.ts). It is rebuilt at brain start and then every hour from:
 * prompts/terms.json, the repo folders, each repo's current branch, open PR titles (gh) and the Kagu OS team names.
 * Each source fails soft: it is skipped and noted, and the file is still written.
 *
 * Priority (higher is more important), the whole rule:
 *   terms.json 100, repo names 80, people 70, current branches 60, PR title words 40.
 * Terms are deduplicated ignoring case, keeping the highest priority, and the file holds at most MAX_TERMS terms.
 *
 * PR titles, branch names and Kagu OS names are untrusted text. Every term goes through `cleanTerm` first, and a
 * PR title only ever gives single distinctive words, never a sentence. Logs hold counts and codes, never terms.
 */
import { execFile } from "node:child_process";
import { readdir, readFile, rename, stat, writeFile, mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { DoctorCheck, HostServices, Logger } from "@assistant/mcp-server";
import { READ_COLUMNS } from "@assistant/tools-kaguos";
import { readVocabulary, VocabularySchema, type Vocabulary, type VocabularySource, type VocabularyTerm } from "@assistant/voice";
import { z } from "zod";
import type { Config } from "./config.js";
import { loadTerms } from "./terms.js";

export const VOCABULARY_FILE = "vocabulary.json";
export const MAX_TERMS = 500;
export const MAX_TERM_LENGTH = 60;
const MAX_TERM_WORDS = 4;
const MAX_PR_WORDS_PER_TITLE = 5;
const MAX_PR_WORDS = 60;
const REFRESH_EVERY_MS = 60 * 60 * 1000;
/** The doctor warns when the file is older than this (the refresh runs hourly). */
export const VOCABULARY_MAX_AGE_MS = 2 * 60 * 60 * 1000;

export const PRIORITY = { terms: 100, repo: 80, person: 70, branch: 60, pr: 40 } as const satisfies Record<string, number>;

export const vocabularyPath = (dataDir: string): string => path.join(dataDir, VOCABULARY_FILE);

// ---------------------------------------------------------------- spoken forms

/** How a written term is said aloud, lowercase words: "TouchPadel" -> "touch padel", "lane/voice" -> "lane slash voice". */
export function spokenForm(term: string): string {
  return term
    .normalize("NFKC")
    .replace(/(\p{N})\.(?=\p{N})/gu, "$1 point ")
    .replace(/\//g, " slash ")
    .replace(/\./g, " dot ")
    .replace(/[-_]+/g, " ")
    .replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2")
    .replace(/(\p{Lu}+)(\p{Lu}\p{Ll})/gu, "$1 $2")
    .replace(/(\p{L})(\p{N})/gu, "$1 $2")
    .replace(/(\p{N})(\p{L})/gu, "$1 $2")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

// ---------------------------------------------------------------- untrusted text

const CONTROL = /[\p{Cc}\p{Cf}\u2028\u2029]/gu;
const PLAUSIBLE = /^[\p{L}\p{N}][\p{L}\p{N}\p{M} ._\-/'’]*$/u;

/**
 * The only way text from outside becomes a term: control characters and newlines go, whitespace collapses, and
 * what is left must look like a word, identifier or name (letters, digits, `. _ - / '`), at most 60 characters
 * and 4 words. Anything else (an email, a URL, a sentence with punctuation, a long line) is dropped, not trimmed.
 */
export function cleanTerm(raw: string): string | undefined {
  const text = raw.replace(CONTROL, " ").replace(/\s+/g, " ").trim();
  if (text.length < 2 || text.length > MAX_TERM_LENGTH) return undefined;
  if (!PLAUSIBLE.test(text) || !/\p{L}/u.test(text) || text.includes("..") || text.includes("//")) return undefined;
  if (text.split(" ").length > MAX_TERM_WORDS) return undefined;
  return text;
}

const TITLE_PREFIX = /^\s*\w+(?:\([^)]*\))?!?:\s*/;

/**
 * Distinctive words from a PR title, never the sentence: identifiers (camelCase, snake_case, kebab-case, paths, digits
 * mixed with letters) and capitalised words that are not the first word. At most 5 per title, each one a single token.
 */
export function prTitleWords(title: string): string[] {
  const tokens = title.replace(CONTROL, " ").replace(TITLE_PREFIX, "").split(/\s+/).filter(Boolean);
  const out: string[] = [];
  tokens.forEach((token, index) => {
    const word = token.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
    if (word.length < 4) return;
    const identifier = /\p{Ll}\p{Lu}/u.test(word) || /[\p{L}\p{N}][-_/.][\p{L}\p{N}]/u.test(word) || (/\p{L}/u.test(word) && /\p{N}/u.test(word));
    const proper = index > 0 && /^\p{Lu}\p{Ll}+$/u.test(word);
    if (!identifier && !proper) return;
    const cleaned = cleanTerm(word);
    if (cleaned && !cleaned.includes(" ") && !out.includes(cleaned)) out.push(cleaned);
  });
  return out.slice(0, MAX_PR_WORDS_PER_TITLE);
}

// ---------------------------------------------------------------- repos

const BACKUP_FOLDER = /(?:\.bak|-bak|-backup|-old|-worktrees| copy(?: \d+)?)$/i;

export interface RepoInfo {
  name: string;
  branch: string | undefined;
}

/**
 * The repo folders in `dir` and each one's current branch (from .git/HEAD, no git command, no network).
 * Skipped: dot folders, backups (`*.bak`, `*-backup`, `* copy`, `*-worktrees`), and worktrees of another repo,
 * which are recognised by `.git` being a file. Folders without a `.git` are listed (they are still his projects).
 */
export async function listRepos(dir: string): Promise<RepoInfo[]> {
  const entries = await readdir(dir);
  const repos: RepoInfo[] = [];
  for (const name of entries.sort()) {
    if (name.startsWith(".") || BACKUP_FOLDER.test(name)) continue;
    const folder = path.join(dir, name);
    const info = await stat(folder).catch(() => undefined);
    if (!info?.isDirectory()) continue;
    const git = await stat(path.join(folder, ".git")).catch(() => undefined);
    if (git?.isFile()) continue;
    repos.push({ name, branch: git?.isDirectory() ? await currentBranch(folder) : undefined });
  }
  return repos;
}

async function currentBranch(folder: string): Promise<string | undefined> {
  const head = await readFile(path.join(folder, ".git", "HEAD"), "utf8").catch(() => "");
  const match = /^ref: refs\/heads\/(.+)\s*$/.exec(head);
  const branch = match?.[1];
  return branch && branch !== "main" && branch !== "master" ? branch : undefined;
}

// ---------------------------------------------------------------- generation

export type SourceName = "terms" | "repos" | "branches" | "prs" | "people";
export interface SourceReport {
  status: "ok" | "skipped";
  count: number;
  /** A short code for a skipped source, never text from the source. */
  code?: string;
}

export interface VocabularyInputs {
  termsFile: string;
  reposDir: string;
  /** Open PR titles, by gh. Throws when gh is missing or fails. */
  listPrTitles: () => Promise<string[]>;
  /** Kagu OS team full names, read as Majed. Throws when Kagu OS cannot be read. */
  listPeople: () => Promise<string[]>;
  now: () => Date;
}

interface Candidate {
  term: string;
  heardAs: string[];
  source: VocabularySource;
  priority: number;
}

class SourceError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

const codeOf = (error: unknown): string => {
  if (error instanceof SourceError) return error.code;
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" && /^[A-Z0-9_]{2,30}$/.test(code) ? code : "failed";
};

/** Builds the vocabulary from every source. Never throws: a failing source is skipped and reported by code. */
export async function generateVocabulary(inputs: VocabularyInputs): Promise<{ vocabulary: Vocabulary; sources: Record<SourceName, SourceReport> }> {
  const candidates: Candidate[] = [];
  const sources = {} as Record<SourceName, SourceReport>;
  const track = async (name: SourceName, load: () => Promise<Candidate[]>): Promise<void> => {
    try {
      const found = await load();
      candidates.push(...found);
      sources[name] = { status: "ok", count: found.length };
    } catch (error) {
      sources[name] = { status: "skipped", count: 0, code: codeOf(error) };
    }
  };

  await track("terms", async () => {
    const loaded = await loadTerms(inputs.termsFile);
    if (loaded.problem) throw new SourceError("INVALID");
    return loaded.terms.flatMap((t) => {
      const term = cleanTerm(t.term);
      return term ? [{ term, heardAs: t.heardAs ?? [], source: "terms" as const, priority: PRIORITY.terms }] : [];
    });
  });

  let repos: RepoInfo[] = [];
  await track("repos", async () => {
    repos = await listRepos(inputs.reposDir);
    return repos.flatMap((r) => {
      const term = cleanTerm(r.name);
      return term ? [{ term, heardAs: [], source: "repo" as const, priority: PRIORITY.repo }] : [];
    });
  });

  await track("branches", async () =>
    repos.flatMap((r) => {
      const term = r.branch ? cleanTerm(r.branch) : undefined;
      return term ? [{ term, heardAs: [], source: "branch" as const, priority: PRIORITY.branch }] : [];
    }),
  );

  await track("prs", async () => {
    const titles = await inputs.listPrTitles();
    return titles
      .flatMap(prTitleWords)
      .slice(0, MAX_PR_WORDS)
      .map((term) => ({ term, heardAs: [], source: "pr" as const, priority: PRIORITY.pr }));
  });

  await track("people", async () => {
    const names = await inputs.listPeople();
    return names.flatMap((name) => {
      const term = cleanTerm(name);
      return term ? [{ term, heardAs: [], source: "person" as const, priority: PRIORITY.person }] : [];
    });
  });

  return { vocabulary: assemble(candidates, inputs.now()), sources };
}

/** Dedupes ignoring case (highest priority wins, mishearings are merged), sorts and caps. */
export function assemble(candidates: readonly Candidate[], now: Date): Vocabulary {
  const byKey = new Map<string, Candidate>();
  for (const c of candidates) {
    const key = c.term.toLowerCase();
    const existing = byKey.get(key);
    if (!existing) byKey.set(key, { ...c, heardAs: [...c.heardAs] });
    else {
      const heardAs = [...new Set([...existing.heardAs, ...c.heardAs])];
      byKey.set(key, c.priority > existing.priority ? { ...c, heardAs } : { ...existing, heardAs });
    }
  }
  const terms: VocabularyTerm[] = [...byKey.values()]
    .map((c) => ({
      term: c.term,
      spoken: [spokenForm(c.term)].filter(Boolean),
      heardAs: [...new Set(c.heardAs.map((h) => h.trim()).filter(Boolean))],
      source: c.source,
      priority: c.priority,
    }))
    .filter((t) => t.spoken.length > 0)
    .sort((a, b) => b.priority - a.priority || (a.term < b.term ? -1 : a.term > b.term ? 1 : 0))
    .slice(0, MAX_TERMS);
  return VocabularySchema.parse({ version: 1, generatedAt: now.toISOString(), terms });
}

/** Write to a temp file in the same folder, then rename: a reader never sees half a file. */
export async function writeVocabularyFile(file: string, vocabulary: Vocabulary): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  try {
    await writeFile(temp, `${JSON.stringify(vocabulary, null, 2)}\n`, "utf8");
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}

/** One refresh: generate, write, log counts and codes only. Never throws. */
export async function refreshVocabulary(inputs: VocabularyInputs, dataDir: string, log: Logger): Promise<void> {
  try {
    const { vocabulary, sources } = await generateVocabulary(inputs);
    await writeVocabularyFile(vocabularyPath(dataDir), vocabulary);
    const skipped = Object.entries(sources).filter(([, s]) => s.status === "skipped").map(([name, s]) => `${name}:${s.code}`);
    log.info(`vocabulary: ${vocabulary.terms.length} terms written`, { counts: Object.fromEntries(Object.entries(sources).map(([n, s]) => [n, s.count])), skipped });
  } catch (error) {
    log.warn("vocabulary: refresh failed", { code: codeOf(error) });
  }
}

/** Refreshes now and then every hour. Returns the timer so the brain can stop it. */
export function startVocabularyRefresh(inputs: VocabularyInputs, dataDir: string, log: Logger): NodeJS.Timeout {
  void refreshVocabulary(inputs, dataDir, log);
  return setInterval(() => void refreshVocabulary(inputs, dataDir, log), REFRESH_EVERY_MS);
}

// ---------------------------------------------------------------- real sources

const exec = promisify(execFile);

const PrList = z.array(z.object({ title: z.string() }));

/** Open PRs by Majed, through the gh CLI. Throws (and the source is skipped) when gh is missing, signed out or offline. */
export function ghPrTitles(run: (bin: string, args: string[]) => Promise<string> = async (bin, args) => (await exec(bin, args, { timeout: 15_000 })).stdout): () => Promise<string[]> {
  return async () => {
    let out: string;
    try {
      out = await run("gh", ["search", "prs", "--author", "@me", "--state", "open", "--json", "title", "--limit", "30"]);
    } catch (error) {
      throw new SourceError((error as NodeJS.ErrnoException).code === "ENOENT" ? "NO_GH" : "GH_FAILED");
    }
    let json: unknown;
    try {
      json = JSON.parse(out);
    } catch {
      throw new SourceError("GH_BAD_JSON");
    }
    const parsed = PrList.safeParse(json);
    if (!parsed.success) throw new SourceError("GH_BAD_SHAPE");
    return parsed.data.map((p) => p.title);
  };
}

const ProfileRows = z.array(z.object({ id: z.string(), full_name: z.string().nullable() }));

/**
 * Team names from `profiles`, as Majed's own user: his session token and the anon key, never the service role.
 * Only `id` and `full_name` are asked for, and they are checked against the Kagu OS read allowlist first.
 */
export function kaguosPeopleNames(options: { supabase: Config["supabase"]; kaguos: HostServices["kaguos"]; fetch: typeof fetch }): () => Promise<string[]> {
  const columns = ["id", "full_name"] as const;
  return async () => {
    if (!options.supabase) throw new SourceError("NOT_CONFIGURED");
    const allowed: readonly string[] = READ_COLUMNS.profiles;
    if (!columns.every((c) => allowed.includes(c))) throw new SourceError("NOT_ALLOWED");
    const params = new URLSearchParams({ select: columns.join(","), limit: "500" });
    params.append("kind", "eq.member");
    let response: Response;
    try {
      response = await options.fetch(`${options.supabase.url}/rest/v1/profiles?${params}`, {
        headers: { apikey: options.supabase.anonKey, authorization: `Bearer ${await options.kaguos.accessToken()}` },
        signal: AbortSignal.timeout(5_000),
      });
    } catch {
      throw new SourceError("KAGUOS_UNREACHABLE");
    }
    if (!response.ok) throw new SourceError(`KAGUOS_HTTP_${response.status}`);
    const parsed = ProfileRows.safeParse(await response.json().catch(() => undefined));
    if (!parsed.success) throw new SourceError("KAGUOS_BAD_SHAPE");
    return parsed.data.flatMap((r) => (r.full_name ? [r.full_name] : []));
  };
}

// ---------------------------------------------------------------- doctor

/** OK with the term count and age; a warning with the fix when the file is missing, invalid or stale. */
export function vocabularyCheck(file: string, now: () => Date = () => new Date()): DoctorCheck {
  const warn = (detail: string, fix: string) => ({ status: "skip" as const, detail: `WARNING: ${detail}`, fix });
  return {
    name: "vocabulary",
    run: async () => {
      const exists = await stat(file).then(() => true, () => false);
      if (!exists) return warn("vocabulary.json has not been written yet", "start the brain (it writes the file at start and hourly): pnpm brain");
      let vocabulary: Vocabulary;
      try {
        vocabulary = await readVocabulary(file);
      } catch (error) {
        return warn(error instanceof Error ? error.message : "vocabulary.json is invalid", "restart the brain to rewrite it, or delete the file");
      }
      const ageMs = now().getTime() - new Date(vocabulary.generatedAt).getTime();
      const age = ageMs < 90_000 ? `${Math.max(0, Math.round(ageMs / 1000))}s` : ageMs < 90 * 60_000 ? `${Math.round(ageMs / 60_000)} min` : `${Math.round(ageMs / 3_600_000)} h`;
      if (ageMs > VOCABULARY_MAX_AGE_MS) return warn(`vocabulary.json is ${age} old (it should refresh hourly)`, "check that the brain is running: pnpm run doctor, then restart it");
      return { status: "ok", detail: `${vocabulary.terms.length} terms, updated ${age} ago` };
    },
  };
}
