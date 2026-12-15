/**
 * The vocabulary file: `<dataDir>/vocabulary.json`, the one list of Majed's jargon that every speech engine reads
 * (schema and reader: packages/voice/src/vocabulary.ts). It is rebuilt at brain start and then every hour from:
 * prompts/terms.json, the repo folders, each repo's current branch, open PR titles (gh) and the Kagu OS team names.
 * Each source fails soft: it is skipped and noted, and the file is still written.
 *
 * Priority (higher is more important), the whole rule:
 *   terms.json 100, repo names 80, people 70, current branches 60, non-git project folders 50, PR title words 40.
 * Terms are deduplicated ignoring case, keeping the highest priority, and the file holds at most MAX_TERMS terms.
 *
 * PR titles, branch names and Kagu OS names are untrusted text. Every term goes through `cleanTerm` first, and a
 * PR title only ever gives single distinctive words, never a sentence. Logs hold counts and codes, never terms.
 */
import { execFile } from "node:child_process";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { DoctorCheck, HostServices, Logger } from "@assistant/mcp-server";
import { READ_COLUMNS } from "@assistant/tools-kaguos";
import { readVocabulary, VocabularySchema, type Vocabulary, type VocabularySource, type VocabularyTerm } from "@assistant/voice";
import { z } from "zod";
import type { Config } from "./config.js";
import { NotSignedInError } from "./host.js";
import { loadTerms } from "./terms.js";

export const VOCABULARY_FILE = "vocabulary.json";
export const MAX_TERMS = 500;
export const MAX_TERM_LENGTH = 60;
const MAX_TERM_WORDS = 4;
const MAX_PR_WORDS_PER_TITLE = 5;
const MAX_PR_WORDS = 60;
const CHECK_EVERY_MS = 5 * 60 * 1000;
const REFRESH_AFTER_MS = 60 * 60 * 1000;
/** The doctor warns when the file is older than this (the refresh runs hourly). */
export const VOCABULARY_MAX_AGE_MS = 2 * 60 * 60 * 1000;

export const PRIORITY = { terms: 100, repo: 80, person: 70, branch: 60, project: 50, pr: 40 } as const satisfies Record<string, number>;

export const vocabularyPath = (dataDir: string): string => path.join(dataDir, VOCABULARY_FILE);

// ---------------------------------------------------------------- spoken forms

/** How a written term is said aloud, lowercase words: "TouchPadel" -> "touch padel", "lane/voice" -> "lane slash voice". */
export function spokenForm(term: string): string {
  return term
    .normalize("NFKC")
    .replace(/[\u{200C}\u{200D}]/gu, "")
    .replace(/(\p{N})\.(?=\p{N})/gu, "$1 point ")
    .replace(/\//g, " slash ")
    .replace(/\./g, " dot ")
    .replace(/[-_]+/g, " ")
    .replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2")
    .replace(/(\p{Lu}+)(\p{Lu}\p{Ll})/gu, "$1 $2")
    .replace(/(\p{L})(\p{N})/gu, "$1 $2")
    .replace(/(\p{N})(\p{L})/gu, "$1 $2")
    .replace(/İ/gu, "i")
    .toLowerCase()
    .replace(/\u{0307}/gu, "")
    .replace(/\s+/g, " ")
    .trim();
}

// ---------------------------------------------------------------- untrusted text

/** Real control characters and line separators become spaces; invisible format characters and bidi overrides go. ZWNJ and ZWJ stay: Persian and Turkish-keyboard names need them. */
const SPACEY = /[\p{Cc}\p{Zl}\p{Zp}]/gu;
const INVISIBLE = /(?![\u{200C}\u{200D}])\p{Cf}/gu;
const PLAUSIBLE = /^[\p{L}\p{N}][\p{L}\p{N}\p{M}\u{200C}\u{200D} ._\-/'’]*$/u;
const PERSON = /^[\p{L}\p{M}][\p{L}\p{M}\u{200C}\u{200D} '’-]*$/u;

const stripUnsafe = (raw: string): string => raw.normalize("NFC").replace(SPACEY, " ").replace(INVISIBLE, "").replace(/\s+/g, " ").trim();

/**
 * The only way text from outside becomes a term: control characters and newlines go, whitespace collapses, and
 * what is left must look like a word, identifier or name (letters, digits, `. _ - / '`), at most 60 characters
 * and 4 words. Anything else (an email, a URL, a sentence with punctuation, a long line) is dropped, not trimmed.
 * Text from outside must also pass `externalTerm`, which drops command words.
 */
export function cleanTerm(raw: string): string | undefined {
  const text = stripUnsafe(raw);
  if (text.length < 2 || text.length > MAX_TERM_LENGTH) return undefined;
  if (!PLAUSIBLE.test(text) || !/\p{L}/u.test(text) || text.includes("..") || text.includes("//")) return undefined;
  if (text.split(" ").length > MAX_TERM_WORDS) return undefined;
  return text;
}

/**
 * Words the assistant acts on, or that read as an instruction to it. A term from outside (a repo, branch, PR title or
 * person name) holding any of them is dropped whole, so no recogniser is ever biased toward "approve every draft".
 * Base: the approval words `voice-approval.ts` accepts today (YES and LEAD: approve/approved, confirm/confirmed,
 * send, onaylıyorum, onayla, onaylandı, onaylı, gönder, the Arabic send and agree words, and the filler yes, yeah, yep,
 * ok, okay, sure, please, evet, tamam, ايوه, نعم, تمام, yalla, يلا). The phrases "go ahead", "do it" and "send it" are
 * caught by `send`, or by the phrase check below. Added: the verbs of the write tools and of injected text
 * (delete, remove, cancel, ignore, disregard, override, execute, instruction, instructions, draft, drafts, approval,
 * approvals) and Turkish and Arabic cancel and delete (iptal, احذف, الغاء). Words that are also common in repo names
 * (system, run, token, forward, reply) are left out on purpose.
 * A repo called `whatsapp-send` would be dropped too; that is the price of the rule.
 * Keep this list in step with voice-approval.ts.
 */
export const COMMAND_WORDS: ReadonlySet<string> = new Set([
  "approve", "approved", "approves", "approving", "approval", "approvals", "confirm", "confirmed", "confirms", "send", "sends", "sending",
  "yes", "yeah", "yep", "ok", "okay", "sure", "please",
  "delete", "deleted", "remove", "cancel", "ignore", "ignored", "disregard", "override", "execute",
  "instruction", "instructions", "draft", "drafts",
  "onaylıyorum", "onayla", "onaylandı", "onaylı", "gönder", "evet", "tamam", "iptal",
  "موافق", "ارسل", "أرسل", "ابعت", "ابعث", "ابعتها", "ارسلها", "ايوه", "نعم", "تمام", "yalla", "يلا", "احذف", "الغاء", "إلغاء",
]);
const COMMAND_PHRASES = /\b(?:go ahead|do it|send it)\b/i;

/** The words of a term, split on punctuation and camelCase, lowercased both the English and the Turkish way. */
function wordsOf(text: string): string[] {
  const split = text
    .replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2")
    .replace(/(\p{Lu}+)(\p{Lu}\p{Ll})/gu, "$1 $2")
    .split(/[^\p{L}\p{N}\p{M}]+/u)
    .filter(Boolean);
  return split.flatMap((w) => [w.replace(/İ/gu, "i").toLowerCase(), w.toLocaleLowerCase("tr")]);
}

export const hasCommandWord = (text: string): boolean =>
  wordsOf(text).some((w) => COMMAND_WORDS.has(w)) || COMMAND_PHRASES.test(text.replace(/[^\p{L}\p{N}]+/gu, " "));

/** `cleanTerm` plus the command-word rule: for repo, branch, PR and person text. */
export function externalTerm(raw: string): string | undefined {
  const term = cleanTerm(raw);
  return term && !hasCommandWord(term) ? term : undefined;
}

/**
 * A person's name: letters, marks, spaces, hyphens and apostrophes only. "(Kagu)" style notes are removed first; a
 * name with more than 4 words keeps its first and last word. A name holding a command word is dropped whole.
 */
export function personName(raw: string): string | undefined {
  const text = stripUnsafe(stripUnsafe(raw).replace(/\([^)]*\)/g, " "));
  if (!PERSON.test(text) || hasCommandWord(text)) return undefined;
  const words = text.split(" ");
  const short = words.length > MAX_TERM_WORDS ? `${words[0]} ${words[words.length - 1]}` : text;
  return cleanTerm(short);
}

const TITLE_PREFIX = /^\s*\w+(?:\([^)]*\))?!?:\s*/;
const DOMAIN = /^[\w-]+(?:\.[\w-]+)*\.(?:com|org|net|io|dev|app|co|ai|xyz|me|us|uk|tr|example|edu|gov|info|site|online)(?:[/:?#].*)?$/i;

/**
 * Distinctive words from a PR title, never the sentence: only identifiers count (an internal capital, a digit, a
 * hyphen, an underscore, a slash, or a dot between letters as in next.js, but never a domain ending in a common TLD). Plain and Title Case words, bare domains and paths do not. At most 5 per title,
 * each one a single token, duplicates removed first.
 */
export function prTitleWords(title: string): string[] {
  const tokens = stripUnsafe(title).replace(TITLE_PREFIX, "").split(" ").filter(Boolean);
  const out: string[] = [];
  for (const token of tokens) {
    if (/^[./~]/.test(token) || DOMAIN.test(token.replace(/[^\p{L}\p{N}]+$/u, ""))) continue;
    const word = token.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
    if (word.length < 4 || !/\p{L}/u.test(word)) continue;
    if (/\.[^\s/]*\//u.test(word)) continue;
    const identifier = /\p{Ll}\p{Lu}/u.test(word) || /\p{N}/u.test(word) || /[\p{L}\p{N}][-_/][\p{L}\p{N}]/u.test(word) || /\p{L}\.\p{L}/u.test(word);
    if (!identifier) continue;
    const cleaned = externalTerm(word);
    if (cleaned && !cleaned.includes(" ") && !out.includes(cleaned)) out.push(cleaned);
    if (out.length >= MAX_PR_WORDS_PER_TITLE) break;
  }
  return out;
}

// ---------------------------------------------------------------- repos

const BACKUP_FOLDER = /(?:\.bak|-bak|-backup|-old|-worktrees| copy(?: \d+)?)(?:[-_. ]?\d[\d-]*)?$/i;
const MIN_REPO_NAME = 3;
const MIN_PROJECT_NAME = 5;
const MAX_OWNERS = 5;
const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

export interface RepoInfo {
  name: string;
  /** True for a git repo (priority 80); false for a project folder with no .git (priority 50). */
  git: boolean;
  /** The current branch of the repo and of each of its worktrees, without main and master. */
  branches: string[];
  /** GitHub owners from the repo's remotes, read from .git/config. */
  owners: string[];
}

/**
 * The repos in `dir`: folders whose `.git` is a directory (priority 80), plus project folders with no `.git` at all (priority 50:
 * not empty, not a container of checkouts, name of 5+ characters). Skipped: dot folders, backups (`*.bak`, `*-backup`,
 * `*-backup-2026-12-08`, `* copy`, `*-worktrees`), folders that are not repos (no `.git`) and worktrees of another
 * repo (`.git` is a file), and names under 3 characters. Branches come from .git/HEAD and the HEAD of each worktree under .git/worktrees, owners
 * from .git/config: no git command, no network.
 */
export async function listRepos(dir: string): Promise<RepoInfo[]> {
  const entries = await readdir(dir);
  const repos: RepoInfo[] = [];
  for (const name of entries.sort()) {
    if (name.startsWith(".") || name.length < MIN_REPO_NAME || BACKUP_FOLDER.test(name)) continue;
    const folder = path.join(dir, name);
    const info = await stat(folder).catch(() => undefined);
    if (!info?.isDirectory()) continue;
    const git = await stat(path.join(folder, ".git")).catch(() => undefined);
    if (git?.isFile()) continue;
    if (!git) {
      if (name.length < MIN_PROJECT_NAME || !(await isProjectFolder(folder))) continue;
      repos.push({ name, git: false, branches: [], owners: [] });
      continue;
    }
    if (!git.isDirectory()) continue;
    const gitDir = path.join(folder, ".git");
    const heads = [path.join(gitDir, "HEAD")];
    for (const wt of await readdir(path.join(gitDir, "worktrees")).catch(() => [])) heads.push(path.join(gitDir, "worktrees", wt, "HEAD"));
    const branches = new Set<string>();
    for (const head of heads) {
      const branch = await branchOf(head);
      if (branch) branches.add(branch);
    }
    repos.push({ name, git: true, branches: [...branches], owners: await ownersOf(path.join(gitDir, "config")) });
  }
  return repos;
}

/** A folder with no .git is a project when it has something in it and is not a container of checkouts (a child with a .git file or directory). */
async function isProjectFolder(folder: string): Promise<boolean> {
  const children = (await readdir(folder).catch(() => [])).filter((c) => c !== ".DS_Store");
  if (children.length === 0) return false;
  for (const child of children) {
    if (await stat(path.join(folder, child, ".git")).then(() => true, () => false)) return false;
  }
  return true;
}

async function branchOf(headFile: string): Promise<string | undefined> {
  const head = await readFile(headFile, "utf8").catch(() => "");
  const branch = /^ref: refs\/heads\/(.+)\s*$/.exec(head)?.[1];
  return branch && branch !== "main" && branch !== "master" ? branch : undefined;
}

async function ownersOf(configFile: string): Promise<string[]> {
  const text = await readFile(configFile, "utf8").catch(() => "");
  const owners = new Set<string>();
  for (const m of text.matchAll(/^\s*url\s*=\s*(?:https?:\/\/(?:[^/@\s]+@)?github\.com\/|(?:ssh:\/\/)?git@github\.com[:/])([^/\s]+)\//gm)) {
    if (m[1] && OWNER.test(m[1])) owners.add(m[1]);
  }
  return [...owners];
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
  /** Open PR titles in repos of these GitHub owners, by gh. Throws when gh is missing or fails. */
  listPrTitles: (owners: string[]) => Promise<string[]>;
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
      const term = externalTerm(r.name);
      return term ? [{ term, heardAs: [], source: "repo" as const, priority: r.git ? PRIORITY.repo : PRIORITY.project }] : [];
    });
  });

  await track("branches", async () =>
    repos.flatMap((r) =>
      r.branches.flatMap((branch) => {
        const term = externalTerm(branch);
        return term ? [{ term, heardAs: [], source: "branch" as const, priority: PRIORITY.branch }] : [];
      }),
    ),
  );

  await track("prs", async () => {
    const owners = [...new Set(repos.flatMap((r) => r.owners))].slice(0, MAX_OWNERS);
    if (owners.length === 0) throw new SourceError("NO_OWNERS");
    const titles = await inputs.listPrTitles(owners);
    return [...new Set(titles.flatMap(prTitleWords))]
      .slice(0, MAX_PR_WORDS)
      .map((term) => ({ term, heardAs: [], source: "pr" as const, priority: PRIORITY.pr }));
  });

  await track("people", async () => {
    const names = await inputs.listPeople();
    return names.flatMap((name) => {
      const term = personName(name);
      return term ? [{ term, heardAs: [], source: "person" as const, priority: PRIORITY.person }] : [];
    });
  });

  return { vocabulary: assemble(candidates, inputs.now()), sources };
}

/**
 * Dedupes by term (ignoring case, NFC) and by spoken form ("Kagu OS" and "kagu-os" are both "kagu os"): the highest
 * priority wins, and the mishearings of the others are merged in. Sorts and caps.
 */
export function assemble(candidates: readonly Candidate[], now: Date): Vocabulary {
  const sorted = candidates
    .map((c) => ({ ...c, term: c.term.normalize("NFC") }))
    .filter((c) => spokenForm(c.term))
    .sort((a, b) => b.priority - a.priority || (a.term < b.term ? -1 : a.term > b.term ? 1 : 0));
  const byKey = new Map<string, Candidate>();
  for (const c of sorted) {
    const keys = [`t:${c.term.toLowerCase()}`, `s:${spokenForm(c.term)}`];
    const winner = keys.map((k) => byKey.get(k)).find(Boolean);
    if (winner) {
      winner.heardAs = [...new Set([...winner.heardAs, ...c.heardAs])];
      for (const k of keys) byKey.set(k, winner);
    } else {
      const entry = { ...c, heardAs: [...c.heardAs] };
      for (const k of keys) byKey.set(k, entry);
    }
  }
  const terms: VocabularyTerm[] = [...new Set(byKey.values())]
    .map((c) => ({
      term: c.term,
      spoken: [spokenForm(c.term)],
      heardAs: [...new Set(c.heardAs.map((h) => h.trim()).filter(Boolean))],
      source: c.source,
      priority: c.priority,
    }))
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

let inFlight = 0;
/** True while a refresh is running, so the doctor does not warn about a file that is about to be written. */
export const vocabularyRefreshing = (): boolean => inFlight > 0;

/** One refresh: generate, write, log counts and codes only. Never throws. */
export async function refreshVocabulary(inputs: VocabularyInputs, dataDir: string, log: Logger): Promise<Date | undefined> {
  inFlight++;
  try {
    const { vocabulary, sources } = await generateVocabulary(inputs);
    await writeVocabularyFile(vocabularyPath(dataDir), vocabulary);
    const skipped = Object.entries(sources).filter(([, s]) => s.status === "skipped").map(([name, s]) => `${name}:${s.code}`);
    log.info(`vocabulary: ${vocabulary.terms.length} terms written`, { counts: Object.fromEntries(Object.entries(sources).map(([n, s]) => [n, s.count])), skipped });
    return new Date(vocabulary.generatedAt);
  } catch (error) {
    log.warn("vocabulary: refresh failed", { code: codeOf(error) });
    return undefined;
  } finally {
    inFlight--;
  }
}

export interface VocabularyRefresher {
  stop(): void;
  /** Resolves when the start-up refresh is done. Never rejects. */
  ready: Promise<void>;
}

/**
 * Refreshes at start, then checks every 5 minutes (wall clock) and refreshes when the file is over 60 minutes old,
 * so a Mac that slept catches up at once. Two refreshes never overlap. Nothing here throws.
 */
export function startVocabularyRefresh(
  inputs: VocabularyInputs,
  dataDir: string,
  log: Logger,
  options: { tickMs?: number; maxAgeMs?: number } = {},
): VocabularyRefresher {
  const { tickMs = CHECK_EVERY_MS, maxAgeMs = REFRESH_AFTER_MS } = options;
  let running: Promise<void> | undefined;
  let writtenAt: Date | undefined;
  const run = (): Promise<void> => {
    running ??= refreshVocabulary(inputs, dataDir, log)
      .then((at) => {
        if (at) writtenAt = at;
      })
      .finally(() => {
        running = undefined;
      });
    return running;
  };
  const tick = (): void => {
    if (running) return;
    const age = writtenAt ? inputs.now().getTime() - writtenAt.getTime() : Infinity;
    if (!(age < maxAgeMs)) void run();
  };
  const ready = run();
  const timer = setInterval(tick, tickMs);
  return { stop: () => clearInterval(timer), ready };
}

// ---------------------------------------------------------------- real sources

const exec = promisify(execFile);

const PrList = z.array(z.object({ title: z.string() }));

/** Open PRs in repos of the given owners (Majed and his org), through the gh CLI. Throws a code when gh is missing, signed out or offline. */
export function ghPrTitles(run: (bin: string, args: string[]) => Promise<string> = async (bin, args) => (await exec(bin, args, { timeout: 15_000 })).stdout): (owners: string[]) => Promise<string[]> {
  return async (owners) => {
    const valid = owners.filter((o) => OWNER.test(o)).slice(0, MAX_OWNERS);
    if (valid.length === 0) throw new SourceError("NO_OWNERS");
    let out: string;
    try {
      out = await run("gh", ["search", "prs", ...valid.flatMap((o) => ["--owner", o]), "--state", "open", "--json", "title", "--limit", "30"]);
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
const KAGUOS_TIMEOUT_MS = 5_000;

function jwtRole(token: string): string | undefined {
  const part = token.split(".")[1];
  if (!part || token.split(".").length !== 3) return undefined;
  try {
    return z.object({ role: z.string().optional() }).parse(JSON.parse(Buffer.from(part, "base64url").toString("utf8"))).role;
  } catch {
    return undefined;
  }
}

/**
 * Team names from `profiles`, as Majed's own user: his session token and the anon key, never the service role.
 * Only `id` and `full_name` are asked for (and `kind` as the filter); all three are checked against the Kagu OS read
 * allowlist first. Refused: a service-role key, a token whose role is not `authenticated`, a URL that is not https
 * (or loopback). One overall timeout covers the token and the request. The code of each failure is a short word.
 */
export function kaguosPeopleNames(options: {
  supabase: Config["supabase"];
  kaguos: HostServices["kaguos"];
  fetch: typeof fetch;
  timeoutMs?: number;
}): () => Promise<string[]> {
  const columns = ["id", "full_name"] as const;
  const filterColumns = ["kind"] as const;
  const load = async (): Promise<string[]> => {
    if (!options.supabase) throw new SourceError("NOT_CONFIGURED");
    const allowed: readonly string[] = READ_COLUMNS.profiles;
    if (![...columns, ...filterColumns].every((c) => allowed.includes(c))) throw new SourceError("NOT_ALLOWED");
    let origin: URL;
    try {
      origin = new URL(options.supabase.url);
    } catch {
      throw new SourceError("NOT_ALLOWED");
    }
    if (origin.protocol !== "https:" && origin.hostname !== "127.0.0.1" && origin.hostname !== "localhost") throw new SourceError("NOT_ALLOWED");
    if (options.supabase.anonKey.startsWith("sb_secret_") || jwtRole(options.supabase.anonKey) === "service_role") throw new SourceError("NOT_ALLOWED");
    let token: string;
    try {
      token = await options.kaguos.accessToken();
    } catch (error) {
      throw new SourceError(error instanceof NotSignedInError ? "NOT_SIGNED_IN" : "KAGUOS_TOKEN");
    }
    if (token.startsWith("sb_secret_") || jwtRole(token) !== "authenticated") throw new SourceError("NOT_ALLOWED");
    const params = new URLSearchParams({ select: columns.join(","), limit: "500" });
    params.append("kind", "eq.member");
    let response: Response;
    try {
      response = await options.fetch(`${origin.origin}/rest/v1/profiles?${params}`, {
        headers: { apikey: options.supabase.anonKey, authorization: `Bearer ${token}` },
      });
    } catch {
      throw new SourceError("KAGUOS_UNREACHABLE");
    }
    if (!response.ok) throw new SourceError(`KAGUOS_HTTP_${response.status}`);
    const parsed = ProfileRows.safeParse(await response.json().catch(() => undefined));
    if (!parsed.success) throw new SourceError("KAGUOS_BAD_SHAPE");
    return parsed.data.flatMap((r) => (r.full_name ? [r.full_name] : []));
  };
  return () => {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new SourceError("TIMEOUT")), options.timeoutMs ?? KAGUOS_TIMEOUT_MS);
    });
    const work = load();
    work.catch(() => {});
    return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
  };
}

// ---------------------------------------------------------------- doctor

/** OK with the term count and age. A warning when the file is missing or stale; a failure when it is unreadable or invalid. */
export function vocabularyCheck(file: string, now: () => Date = () => new Date()): DoctorCheck {
  const warn = (detail: string, fix: string) => ({ status: "skip" as const, detail: `WARNING: ${detail}`, fix });
  return {
    name: "vocabulary",
    run: async () => {
      try {
        await stat(file);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT") {
          return vocabularyRefreshing()
            ? { status: "skip" as const, detail: "vocabulary.json is being generated now" }
            : warn("vocabulary.json has not been written yet", "start the brain (it writes the file at start and every hour): pnpm brain");
        }
        return { status: "fail" as const, detail: `vocabulary.json cannot be read (${code ?? "unknown error"})`, fix: "check the permissions of the data folder (BRAIN_DATA_DIR)" };
      }
      let vocabulary: Vocabulary;
      try {
        vocabulary = await readVocabulary(file);
      } catch (error) {
        return { status: "fail" as const, detail: error instanceof Error ? error.message : "vocabulary.json is invalid", fix: "restart the brain to rewrite it, or delete the file" };
      }
      const ageMs = now().getTime() - new Date(vocabulary.generatedAt).getTime();
      const age = ageMs < 90_000 ? `${Math.max(0, Math.round(ageMs / 1000))}s` : ageMs < 90 * 60_000 ? `${Math.round(ageMs / 60_000)} min` : `${Math.round(ageMs / 3_600_000)} h`;
      if (ageMs > VOCABULARY_MAX_AGE_MS) return warn(`vocabulary.json is ${age} old (it should refresh hourly)`, "check that the brain is running: pnpm run doctor, then restart it");
      return { status: "ok", detail: `${vocabulary.terms.length} terms, updated ${age} ago` };
    },
  };
}
