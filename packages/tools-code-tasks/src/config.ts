/**
 * The repo list Majed keeps, and the settings this package reads from the
 * environment by name.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { HostServices } from "@assistant/mcp-server";
import { z } from "zod";

/** At most two tasks at once: they share Majed's subscription with his own sessions. */
export const MAX_CONCURRENT_TASKS = 2;

export const RepoSchema = z.object({
  /** What Majed and the model call it, e.g. "touchpadel". */
  name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,40}$/, "repo names are lowercase letters, digits and dashes"),
  /** Majed's local clone. Tasks never touch its working copy; they add a worktree beside it. */
  path: z.string().refine((p) => path.isAbsolute(p), "path must be absolute"),
  /** owner/repo on GitHub, where the pull request opens. */
  github: z.string().regex(/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/, "github is owner/repo"),
  /** The branch pull requests target. Never pushed to. */
  baseBranch: z.string().regex(/^[A-Za-z0-9._/-]+$/).default("main"),
  /** Run in the worktree after Claude finishes; the result goes in the PR. */
  testCommand: z.string().min(1).optional(),
  /** Extra Claude Code permission rules for Bash in this repo, e.g. "Bash(pnpm lint:*)". */
  allowedBash: z.array(z.string().regex(/^Bash\(.+\)$/)).optional(),
});
export type Repo = z.infer<typeof RepoSchema>;

export const ReposFileSchema = z.object({ repos: z.array(RepoSchema) }).superRefine((file, ctx) => {
  const seen = new Set<string>();
  for (const repo of file.repos) {
    if (seen.has(repo.name)) ctx.addIssue({ code: "custom", message: `repo "${repo.name}" is listed twice` });
    seen.add(repo.name);
  }
});

export interface Settings {
  reposFile: string;
  claudeBin: string;
  claudeModel: string | undefined;
  ghBin: string;
  gitBin: string;
  /** Per task. */
  timeoutMs: number;
  testTimeoutMs: number;
  maxBudgetUsd: number;
  /** Worktrees and the task log live here. */
  dir: string;
}

const EnvSchema = z.object({
  CODE_TASKS_REPOS_FILE: z.string().min(1).optional(),
  CODE_TASKS_CLAUDE_BIN: z.string().min(1).optional(),
  CLAUDE_BIN: z.string().min(1).optional(),
  CODE_TASKS_MODEL: z.string().min(1).optional(),
  CLAUDE_MODEL: z.string().min(1).optional(),
  CODE_TASKS_GH_BIN: z.string().min(1).default("gh"),
  CODE_TASKS_GIT_BIN: z.string().min(1).default("git"),
  CODE_TASKS_TIMEOUT_MS: z.coerce.number().int().min(60_000).default(30 * 60_000),
  CODE_TASKS_TEST_TIMEOUT_MS: z.coerce.number().int().min(10_000).default(10 * 60_000),
  CODE_TASKS_MAX_BUDGET_USD: z.coerce.number().min(0.01).default(5),
});

const NAMES = Object.keys(EnvSchema.shape) as Array<keyof typeof EnvSchema.shape>;

export function loadSettings(host: HostServices): Settings {
  const raw: Record<string, string> = {};
  for (const name of NAMES) {
    const value = host.env(name);
    if (value !== undefined && value !== "") raw[name] = value;
  }
  const parsed = EnvSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`Invalid code-tasks settings:\n${z.prettifyError(parsed.error)}`);
  const e = parsed.data;
  const dir = path.join(host.dataDir, "code-tasks");
  return {
    reposFile: e.CODE_TASKS_REPOS_FILE ?? path.join(dir, "repos.json"),
    claudeBin: e.CODE_TASKS_CLAUDE_BIN ?? e.CLAUDE_BIN ?? "claude",
    claudeModel: e.CODE_TASKS_MODEL ?? e.CLAUDE_MODEL,
    ghBin: e.CODE_TASKS_GH_BIN,
    gitBin: e.CODE_TASKS_GIT_BIN,
    timeoutMs: e.CODE_TASKS_TIMEOUT_MS,
    testTimeoutMs: e.CODE_TASKS_TEST_TIMEOUT_MS,
    maxBudgetUsd: e.CODE_TASKS_MAX_BUDGET_USD,
    dir,
  };
}

/** Read fresh on every use, so edits to the list apply without restarting the brain. */
export async function loadRepos(file: string): Promise<Repo[]> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`${file} is not valid JSON.`);
  }
  const parsed = ReposFileSchema.safeParse(json);
  if (!parsed.success) throw new Error(`${file} is not a valid repo list:\n${z.prettifyError(parsed.error)}`);
  return parsed.data.repos;
}
