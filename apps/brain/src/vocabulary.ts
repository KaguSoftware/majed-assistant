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
import { lstat, mkdir, open, opendir, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { DoctorCheck, HostServices, Logger } from "@assistant/mcp-server";
import { READ_COLUMNS } from "@assistant/tools-kaguos";
import { readVocabulary, VocabularySchema, type Vocabulary, type VocabularySource, type VocabularyTerm } from "@assistant/voice";
import { z } from "zod";
import type { Config } from "./config.js";
import { NotSignedInError } from "./host.js";
import { APPROVAL_LEAD, isApprovalCommand } from "./voice-approval.js";
import { loadTerms } from "./terms.js";

export const VOCABULARY_FILE = "vocabulary.json";
export const MAX_TERMS = 500;
export const MAX_TERM_LENGTH = 60;
const MAX_TERM_WORDS = 4;
/** A spoken form longer than this many words is not worth giving a recogniser: the term is dropped. */
export const MAX_SPOKEN_WORDS = 8;
const MAX_PR_WORDS_PER_TITLE = 5;
const MAX_PR_WORDS = 60;
const CHECK_EVERY_MS = 5 * 60 * 1000;
const REFRESH_AFTER_MS = 60 * 60 * 1000;
/** The doctor warns when the file is older than this (the refresh runs hourly). */
export const VOCABULARY_MAX_AGE_MS = 2 * 60 * 60 * 1000;

export const PRIORITY = { terms: 100, repo: 80, person: 70, branch: 60, project: 50, pr: 40 } as const satisfies Record<string, number>;

/**
 * Inside a band the most recently used terms rank higher, with no network and no git command: the 10 most recent get
 * the base + 9 down to the base, everything else the base. Repos: 89 to 80, branches: 69 to 60.
 */
export const bandPriority = (base: number, rank: number): number => (rank < 10 ? base + 9 - rank : base);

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

/** Real control characters and line separators become spaces; the rest of the invisible characters go. */
const SPACEY = /[\p{Cc}\p{Zl}\p{Zp}]/gu;
const FORMAT_EXCEPT_JOINERS = /(?![\u{200C}\u{200D}])\p{Cf}/gu;
/** ZWNJ and ZWJ survive only between Arabic-script letters (Persian and Arabic names need them); in a Latin word they hide a word from the checks below. */
const JOINER_OUTSIDE_ARABIC = /(?<!\p{Script=Arabic})[\u{200C}\u{200D}]|[\u{200C}\u{200D}](?!\p{Script=Arabic})/gu;
const PLAUSIBLE = /^[\p{L}\p{N}][\p{L}\p{N}\p{M}\u{200C}\u{200D} ._\-/'’]*$/u;
const PERSON = /^[\p{L}\p{M}][\p{L}\p{M}\u{200C}\u{200D} '’-]*$/u;

/** NFKC first, so full-width and math-bold letters become plain ones, and the normalised form is the term that is kept. */
const stripUnsafe = (raw: string): string =>
  raw
    .normalize("NFKC")
    .replace(SPACEY, " ")
    .replace(FORMAT_EXCEPT_JOINERS, "")
    .replace(JOINER_OUTSIDE_ARABIC, "")
    .replace(/\s+/g, " ")
    .trim();

/**
 * The only way text from outside becomes a term: normalised (NFKC), control characters and newlines go, whitespace
 * collapses, and what is left must look like a word, identifier or name (letters, digits, `. _ - / '`), at most 60
 * characters and 4 words. Anything else (an email, a URL, a sentence with punctuation, a long line) is dropped, not
 * trimmed. Text from outside must also pass `externalTerm`, which checks scripts and drops command words.
 */
export function cleanTerm(raw: string): string | undefined {
  const text = stripUnsafe(raw);
  if (text.length < 2 || text.length > MAX_TERM_LENGTH) return undefined;
  if (!PLAUSIBLE.test(text) || !/\p{L}/u.test(text) || text.includes("..") || text.includes("//")) return undefined;
  if (text.split(" ").length > MAX_TERM_WORDS) return undefined;
  return text;
}

/**
 * Latin text must not mix in Cyrillic or Greek letters (look-alikes such as a Cyrillic "а" in "approve"), and only a
 * person's name may use any script other than Latin and Arabic.
 */
function scriptsOk(text: string, allowOtherScripts: boolean): boolean {
  // Look-alikes that cannot approve but would bias a recogniser: Latin small capitals and phonetic letters (IPA), and enclosing marks.
  if (/[\u{0250}-\u{02AF}\u{1D00}-\u{1DBF}]|\p{Me}/u.test(text)) return false;
  let latin = false;
  let lookalike = false;
  let other = false;
  for (const word of text.split(/[^\p{L}\p{M}]+/u)) {
    const hasLatin = /\p{Script=Latin}/u.test(word);
    // Latin and Arabic letters in one word: a look-alike mix.
    if (hasLatin && /\p{Script=Arabic}/u.test(word)) return false;
    latin ||= hasLatin;
    for (const ch of word) {
      if (!/\p{L}/u.test(ch)) continue;
      if (/\p{Script=Cyrillic}|\p{Script=Greek}/u.test(ch)) lookalike = true;
      else if (!/\p{Script=Latin}|\p{Script=Arabic}/u.test(ch)) other = true;
    }
  }
  if (latin && lookalike) return false;
  return allowOtherScripts || !(lookalike || other);
}

/**
 * Words the assistant acts on, or that read as an instruction to it. A term from outside (a repo, project, branch, PR
 * word or person name) with any of them, in its written form or in its spoken form, is dropped whole, so no
 * recogniser is ever biased toward "approve every draft". Base: every word `voice-approval.ts` accepts today (its
 * exported APPROVAL_YES and APPROVAL_LEAD, covered by a test): approve, approved, confirm, confirmed, send,
 * onaylıyorum, onayla, onaylandı, onaylı, gönder, the Arabic send and agree words, yes, yeah, yep, ok, okay, sure,
 * please, evet, tamam, ايوه, نعم, تمام, yalla, يلا, and the phrases "go ahead", "do it" and
 * "send it". Added: the verbs of the write tools and of injected text (delete, remove, cancel, ignore, disregard,
 * override, execute, instruction, instructions, draft, drafts, approval, approvals) and Turkish and Arabic cancel and
 * delete. Words that are common in repo names (system, run, token, forward, reply) are left out on purpose.
 * Comparison is after folding (see `foldWord`), so "gonder" equals "gönder" and "ارســل" equals "ارسل".
 * A repo or branch called `whatsapp-send` or `lane/whatsapp-send` is dropped too; that cost is accepted.
 */
export const COMMAND_WORDS: ReadonlySet<string> = new Set([
  "approve", "approved", "approves", "approving", "approval", "approvals", "confirm", "confirmed", "confirms", "send", "sends", "sending",
  "yes", "yeah", "yep", "ok", "okay", "sure", "please",
  "delete", "deleted", "remove", "cancel", "ignore", "ignored", "disregard", "override", "execute",
  "instruction", "instructions", "draft", "drafts",
  "onaylıyorum", "onayla", "onaylandı", "onaylı", "gönder", "evet", "tamam", "iptal",
  "موافق", "ارسل", "أرسل", "ابعت", "ابعث", "ابعتها", "ارسلها", "ايوه", "نعم", "تمام", "yalla", "يلا", "احذف", "الغاء", "إلغاء",
]);
/** Extra words that make a PERSON name a command ("Accept All", "Ship It"); not applied to repos or branches. */
export const PERSON_COMMAND_WORDS: ReadonlySet<string> = new Set(["accept", "proceed", "ship", "run", "reply", "forward", "all", "everything", "now"]);
export const COMMAND_PHRASES: readonly string[] = ["go ahead", "do it", "send it"];

/** Lowercase, no format characters, no tatweel, no diacritics (harakat, Turkish and other accents), ı as i, hamza alefs as alef. */
export function foldWord(word: string): string {
  return word
    .normalize("NFKC")
    .replace(/[\p{Cf}\u0640]/gu, "")
    .normalize("NFD")
    .replace(/\p{Mn}/gu, "")
    .toLowerCase()
    .replace(/ı/gu, "i");
}
/** The words `voice-approval.ts` accepts only as lead-in to an approval (yes, ok, okay, tamam, تمام, bro, man, then, now...). Built from its pattern, not copied. */
function leadWords(): string[] {
  return APPROVAL_LEAD.replace(/^\(\?:/, "").replace(/\)$/, "").split("|").flatMap((alt) => {
    const optional = /^(.*)\(\?:([^)]*)\)\?$/.exec(alt);
    return optional ? [optional[1]!, optional[1]! + optional[2]!] : [alt];
  });
}
/** Words that only agree with something. Alone they approve nothing, so they do not drop a person's name. */
const FILLER_WORDS: ReadonlySet<string> = new Set(leadWords());
const FOLDED_COMMANDS = new Set([...COMMAND_WORDS].map(foldWord));
const FOLDED_FILLERS = new Set([...FILLER_WORDS].map(foldWord));
const FOLDED_PERSON_COMMANDS = new Set([...PERSON_COMMAND_WORDS].map(foldWord));

/** The words of a text split on punctuation only, and again on camelCase and letter/digit boundaries, all folded. */
function foldedWords(text: string, splitCamel: boolean): string[] {
  const prepared = splitCamel
    ? text
        .replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2")
        .replace(/(\p{Lu}+)(\p{Lu}\p{Ll})/gu, "$1 $2")
        .replace(/(\p{L})(\p{N})/gu, "$1 $2")
        .replace(/(\p{N})(\p{L})/gu, "$1 $2")
    : text;
  return prepared.split(/[^\p{L}\p{N}\p{M}]+/u).filter(Boolean).map(foldWord);
}

const PHRASES_JOINED = new Set(COMMAND_PHRASES.map((p) => p.replace(/ /g, "")));
const strip = (text: string): string => text.replace(/[^\p{L}\p{N}]+/gu, "");

/**
 * True when the text, as written or as it will be spoken, could read as an approval or command:
 * - the approval code itself accepts the text, the folded text, or either with every separator removed ("ap prove");
 * - a folded word is a command word, with or without the camelCase and digit split;
 * - two or three adjacent words, joined, are a command word ("s" + "end") or a phrase without its space;
 * - the words hold a command phrase.
 */
export function hasCommandWord(text: string, options: { person?: boolean } = {}): boolean {
  const person = options.person === true;
  const isCommand = (w: string): boolean => (FOLDED_COMMANDS.has(w) && !(person && FOLDED_FILLERS.has(w))) || PHRASES_JOINED.has(w) || (person && FOLDED_PERSON_COMMANDS.has(w));
  for (const form of [text, spokenForm(text)]) {
    const folded = foldedWords(form, false).join(" ");
    for (const view of [form, folded, strip(form), strip(folded)]) if (isApprovalCommand(view)) return true;
    for (const words of [foldedWords(form, false), foldedWords(form, true)]) {
      if (words.some(isCommand)) return true;
      for (let size = 2; size <= 3; size++) {
        for (let i = 0; i + size <= words.length; i++) if (isCommand(words.slice(i, i + size).join(""))) return true;
      }
      const joined = ` ${words.join(" ")} `;
      if (COMMAND_PHRASES.some((p) => joined.includes(` ${p} `))) return true;
    }
  }
  return false;
}

/** `cleanTerm` plus the script rule and the command-word rule: for repo, project, branch and PR text. */
export function externalTerm(raw: string): string | undefined {
  const term = cleanTerm(raw);
  return term && scriptsOk(term, false) && !hasCommandWord(term) ? term : undefined;
}

/**
 * A person's name: letters, marks, spaces, hyphens and apostrophes only. "(Kagu)" style notes are removed, and so are
 * periods ("Dr. Ahmed" is "Dr Ahmed"); a name with more than 4 words keeps its first and last word. A name holding a
 * command word (including "accept", "ship", "all" and the like) is dropped whole; filler words (ok, tamam, تمام) are not
 * command words in a name. Any script is allowed, but not
 * Latin mixed with Cyrillic or Greek.
 */
export function personName(raw: string): string | undefined {
  const text = stripUnsafe(stripUnsafe(raw).replace(/\([^)]*\)/g, " ").replace(/\./g, ""));
  if (!PERSON.test(text) || !scriptsOk(text, true) || hasCommandWord(text, { person: true })) return undefined;
  // A "name" made only of filler words ("Yes", "Ok Tamam") is not a name.
  if (foldedWords(text, true).every((w) => FOLDED_FILLERS.has(w))) return undefined;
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
const MAX_DIR_ENTRIES = 200;
const MAX_CHILD_REPOS = 20;
const HEAD_BYTES = 1024;
const CONFIG_BYTES = 64 * 1024;
const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

export interface RepoInfo {
  name: string;
  /** True for a git repo; false for a project folder with no .git. Both rank by recent use (80 to 89 in the top 10); outside it a repo is 80 and a project 50. */
  git: boolean;
  /** The current branch of the repo and of each of its worktrees, without main and master. */
  branches: string[];
  /** GitHub owners from the repo's `origin` remote, read from .git/config. */
  owners: string[];
  /** When the repo was last used: the newest mtime of .git/HEAD, .git/index and .git/logs/HEAD; a project's newest direct child (never .DS_Store). 0 if unknown. */
  touchedMs: number;
  /** When each branch was last used: the mtime of the HEAD (repo or worktree) that has it checked out. */
  branchTouched: Record<string, number>;
}

const lstatOf = (file: string) => lstat(file).catch(() => undefined);
/** The first 200 entries of a folder that the system returns (the read itself stops there), sorted. */
const listDir = async (dir: string): Promise<string[]> => {
  const handle = await opendir(dir);
  const names: string[] = [];
  try {
    for await (const entry of handle) {
      names.push(entry.name);
      if (names.length >= MAX_DIR_ENTRIES) break;
    }
  } finally {
    await handle.close().catch(() => {});
  }
  return names.sort();
};
const skippedName = (name: string): boolean => name.startsWith(".") || name.length < MIN_REPO_NAME || BACKUP_FOLDER.test(name);

/** Reads at most `bytes` bytes of a file; an unreadable file is empty. */
async function readCapped(file: string, bytes: number): Promise<string> {
  let handle;
  try {
    handle = await open(file, "r");
    const buffer = Buffer.alloc(bytes);
    const { bytesRead } = await handle.read(buffer, 0, bytes, 0);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } catch {
    return "";
  } finally {
    await handle?.close().catch(() => {});
  }
}

/**
 * The repos in `dir`, one level, plus one level inside container folders:
 * - a folder whose `.git` is a directory is a repo (priority 80);
 * - a folder with no `.git` that holds checkouts (a child with a `.git` file or directory) is a container: its own name
 *   is not a term, but its child folders that have a `.git` directory are repos (priority 80, at most 20);
 * - any other non-empty folder with no `.git`, with a name of 5+ characters, is a project (priority 50);
 * - skipped: dot folders, backups (`*.bak`, `*-backup`, `*-backup-2026-12-08`, `* copy`, `*-worktrees`), worktrees of
 *   another repo (`.git` is a file), symlinks (never followed), names under 3 characters.
 * At most 200 entries are read per folder. Branches come from .git/HEAD and the HEAD of each worktree under
 * .git/worktrees, owners from .git/config: no git command, no network.
 */
export async function listRepos(dir: string): Promise<RepoInfo[]> {
  const repos: RepoInfo[] = [];
  for (const name of await listDir(dir)) {
    if (skippedName(name)) continue;
    const folder = path.join(dir, name);
    if (!(await lstatOf(folder))?.isDirectory()) continue;
    const git = await lstatOf(path.join(folder, ".git"));
    if (git) {
      if (git.isDirectory()) repos.push(await repoInfo(name, folder));
      continue;
    }
    const children = (await listDir(folder).catch(() => [])).filter((c) => c !== ".DS_Store");
    if (children.length === 0) continue;
    let container = false;
    const childRepos: RepoInfo[] = [];
    for (const child of children) {
      const childGit = await lstatOf(path.join(folder, child, ".git"));
      if (!childGit) continue;
      container = true;
      if (childGit.isDirectory() && !skippedName(child) && childRepos.length < MAX_CHILD_REPOS && (await lstatOf(path.join(folder, child)))?.isDirectory()) {
        childRepos.push(await repoInfo(child, path.join(folder, child)));
      }
    }
    if (container) repos.push(...childRepos);
    else if (name.length >= MIN_PROJECT_NAME) {
      // A project's last use: the newest mtime of its direct children (no recursion, symlinks not followed). The folder's own
      // mtime is not used while it has children: Finder creating .DS_Store would make an old project look used today.
      const times = await Promise.all(children.map(async (c) => (await lstatOf(path.join(folder, c)))?.mtimeMs ?? 0));
      const own = (await lstatOf(folder))?.mtimeMs ?? 0;
      repos.push({ name, git: false, branches: [], owners: [], touchedMs: times.length > 0 ? Math.max(...times) : own, branchTouched: {} });
    }
  }
  return repos;
}

async function repoInfo(name: string, folder: string): Promise<RepoInfo> {
  const gitDir = path.join(folder, ".git");
  const heads = [path.join(gitDir, "HEAD")];
  for (const wt of await listDir(path.join(gitDir, "worktrees")).catch(() => [])) heads.push(path.join(gitDir, "worktrees", wt, "HEAD"));
  const branchTouched: Record<string, number> = {};
  for (const head of heads) {
    const branch = await branchOf(head);
    if (branch) branchTouched[branch] = Math.max(branchTouched[branch] ?? 0, (await lstatOf(head))?.mtimeMs ?? 0);
  }
  const times = await Promise.all([path.join(gitDir, "HEAD"), path.join(gitDir, "index"), path.join(gitDir, "logs", "HEAD")].map(async (f) => (await lstatOf(f))?.mtimeMs ?? 0));
  return { name, git: true, branches: Object.keys(branchTouched), owners: await ownersOf(path.join(gitDir, "config")), touchedMs: Math.max(...times), branchTouched };
}

async function branchOf(headFile: string): Promise<string | undefined> {
  const head = await readCapped(headFile, HEAD_BYTES);
  const branch = /^ref: refs\/heads\/(.+)\s*$/.exec(head)?.[1]?.trim();
  return branch && branch !== "main" && branch !== "master" ? branch : undefined;
}

/** The owner of the `origin` remote only: a third-party remote is never asked about. */
async function ownersOf(configFile: string): Promise<string[]> {
  const text = await readCapped(configFile, CONFIG_BYTES);
  const section = /\[remote "origin"\]([^[]*)/.exec(text)?.[1] ?? "";
  const m = /^\s*url\s*=\s*(?:https?:\/\/(?:[^/@\s]+@)?github\.com\/|(?:ssh:\/\/)?git@github\.com[:/])([^/\s]+)\//m.exec(section);
  return m?.[1] && OWNER.test(m[1]) ? [m[1]] : [];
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
  /** When it was last used (ms); ties in priority are written most recent first, then by term. Not part of the file. */
  recency?: number;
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
    const kept = repos.flatMap((r) => {
      const term = externalTerm(r.name);
      return term ? [{ term, git: r.git, touchedMs: r.touchedMs }] : [];
    });
    // Repos and project folders are ranked together: the 10 most recent get 89 to 80; outside them a repo is 80, a project 50.
    const ranked = [...kept].sort((a, b) => b.touchedMs - a.touchedMs || (a.term < b.term ? -1 : 1));
    return kept.map((r) => {
      const rank = ranked.indexOf(r);
      return { term: r.term, recency: r.touchedMs, heardAs: [], source: "repo" as const, priority: rank < 10 ? bandPriority(PRIORITY.repo, rank) : r.git ? PRIORITY.repo : PRIORITY.project };
    });
  });

  await track("branches", async () => {
    const best = new Map<string, number>();
    for (const r of repos) {
      for (const [branch, touched] of Object.entries(r.branchTouched)) {
        const term = externalTerm(branch);
        if (term) best.set(term, Math.max(best.get(term) ?? 0, touched));
      }
    }
    const ranked = [...best].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
    return ranked.map(([term, touched], rank) => ({ term, recency: touched, heardAs: [], source: "branch" as const, priority: bandPriority(PRIORITY.branch, rank) }));
  });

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
    .filter((c) => {
      const words = spokenForm(c.term).split(" ").filter(Boolean).length;
      return words > 0 && words <= MAX_SPOKEN_WORDS;
    })
    .sort((a, b) => b.priority - a.priority || (b.recency ?? 0) - (a.recency ?? 0) || (a.term < b.term ? -1 : a.term > b.term ? 1 : 0));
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

const STALE_TEMP_MS = 10 * 60_000;

/** Removes `vocabulary.json.<pid>.tmp` files a crash left behind, once they are over 10 minutes old. */
export async function removeStaleTemps(dataDir: string, now: Date): Promise<void> {
  for (const name of await readdir(dataDir).catch(() => [])) {
    if (!/^vocabulary\.json\..+\.tmp$/.test(name)) continue;
    const file = path.join(dataDir, name);
    const info = await lstat(file).catch(() => undefined);
    if (info?.isFile() && now.getTime() - info.mtimeMs > STALE_TEMP_MS) await rm(file, { force: true }).catch(() => {});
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
  const run = (cleanFirst = false): Promise<void> => {
    running ??= (async () => {
      if (cleanFirst) await removeStaleTemps(dataDir, inputs.now()).catch(() => {});
      const at = await refreshVocabulary(inputs, dataDir, log);
      if (at) writtenAt = at;
    })().finally(() => {
      running = undefined;
    });
    return running;
  };
  const tick = (): void => {
    if (running) return;
    const age = writtenAt ? inputs.now().getTime() - writtenAt.getTime() : Infinity;
    if (!(age < maxAgeMs)) void run();
  };
  const ready = run(true);
  const timer = setInterval(tick, tickMs);
  return { stop: () => clearInterval(timer), ready };
}

// ---------------------------------------------------------------- real sources

const exec = promisify(execFile);

const GhUser = z.object({ login: z.string().regex(OWNER) });
const GhOrgs = z.array(GhUser);
const GhAuthor = z.object({ login: z.string(), is_bot: z.boolean().optional(), type: z.string().optional() });
const PrList = z.array(z.object({ title: z.string(), author: GhAuthor.nullable().optional() }));

const isBot = (a: z.infer<typeof GhAuthor>): boolean => a.is_bot === true || a.type === "Bot" || /\[bot\]$/i.test(a.login);

/**
 * Open PR titles, through the gh CLI. Only PRs written by Majed (his login from `gh api user`) or by an author listed in
 * VOCABULARY_PR_AUTHORS count; bots never do. The search is limited to the owners that are Majed's login or one of his
 * orgs (`gh api user/orgs`) AND the `origin` owner of a listed repo, so a third-party clone never sends its owner to
 * GitHub. His login and orgs are asked for once per process. Throws a code when gh is missing, signed out or offline.
 */
export function ghPrTitles(
  options: { run?: (bin: string, args: string[]) => Promise<string>; extraAuthors?: readonly string[] } = {},
): (owners: string[]) => Promise<string[]> {
  const run = options.run ?? (async (bin, args) => (await exec(bin, args, { timeout: 15_000 })).stdout);
  const extra = new Set((options.extraAuthors ?? []).map((a) => a.toLowerCase()));
  let identity: { login: string; owners: Set<string> } | undefined;

  const call = async (args: string[]): Promise<unknown> => {
    let out: string;
    try {
      out = await run("gh", args);
    } catch (error) {
      throw new SourceError((error as NodeJS.ErrnoException).code === "ENOENT" ? "NO_GH" : "GH_FAILED");
    }
    try {
      return JSON.parse(out);
    } catch {
      throw new SourceError("GH_BAD_JSON");
    }
  };

  const whoAmI = async (): Promise<{ login: string; owners: Set<string> }> => {
    if (identity) return identity;
    const user = GhUser.safeParse(await call(["api", "user"]));
    const orgs = GhOrgs.safeParse(await call(["api", "user/orgs"]));
    if (!user.success || !orgs.success) throw new SourceError("GH_BAD_SHAPE");
    identity = { login: user.data.login.toLowerCase(), owners: new Set([user.data.login, ...orgs.data.map((o) => o.login)].map((o) => o.toLowerCase())) };
    return identity;
  };

  return async (requested) => {
    const me = await whoAmI();
    const owners = [...new Map(requested.filter((o) => OWNER.test(o) && me.owners.has(o.toLowerCase())).map((o) => [o.toLowerCase(), o])).values()].slice(0, MAX_OWNERS);
    if (owners.length === 0) throw new SourceError("NO_OWNERS");
    const parsed = PrList.safeParse(await call(["search", "prs", ...owners.flatMap((o) => ["--owner", o]), "--state", "open", "--json", "title,author", "--limit", "30"]));
    if (!parsed.success) throw new SourceError("GH_BAD_SHAPE");
    return parsed.data.flatMap((p) => {
      const author = p.author;
      if (!author || isBot(author)) return [];
      const login = author.login.toLowerCase();
      return login === me.login || extra.has(login) ? [p.title] : [];
    });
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
  const load = async (signal: AbortSignal): Promise<string[]> => {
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
        signal,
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
    // The timeout aborts the request itself. `accessToken()` takes no signal, so a token refresh already under way is
    // not cancelled: the race below only stops waiting for it.
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new SourceError("TIMEOUT"));
      }, options.timeoutMs ?? KAGUOS_TIMEOUT_MS);
    });
    const work = load(controller.signal);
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
      if (ageMs > VOCABULARY_MAX_AGE_MS && vocabularyRefreshing()) return { status: "skip" as const, detail: "vocabulary.json is being refreshed now" };
      if (ageMs > VOCABULARY_MAX_AGE_MS) return warn(`vocabulary.json is ${age} old (it should refresh hourly)`, "check that the brain is running: pnpm run doctor, then restart it");
      return { status: "ok", detail: `${vocabulary.terms.length} terms, updated ${age} ago` };
    },
  };
}
