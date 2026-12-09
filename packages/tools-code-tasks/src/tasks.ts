/**
 * Runs approved code tasks: worktree and branch, headless Claude Code,
 * tests, commit, push of the task branch, pull request, report.
 *
 * `start` is only ever reached from an approved code_task_start draft (see
 * index.ts). At most MAX_CONCURRENT_TASKS run at once.
 *
 * Main is never touched:
 *   - the task works in its own worktree on assistant/…, never in Majed's clone
 *   - Claude cannot commit, push or switch branches, and has no credentials
 *   - before pushing, the runner checks that the base branch did not move
 *     and that every commit is Majed's own with no AI trailers
 *   - the only push is refs/heads/assistant/… to the same name, without --force
 *   - the runner never merges
 */
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Logger } from "@assistant/mcp-server";
import { z } from "zod";
import { assertClean, attributionProblems, AuthorshipError, commitMessage, filePathProblems, scrubAttribution } from "./authorship.js";
import { parseReport, taskPrompt, type ClaudeTaskRunner } from "./claude-runner.js";
import { MAX_CONCURRENT_TASKS, type Repo } from "./config.js";
import { tail, type Exec } from "./exec.js";
import { assertTaskBranch, Git, isolatedGitEnv, MainGuardError, runnerEnv, sandboxEnv } from "./git.js";

export const TaskStatusSchema = z.enum(["running", "done", "failed", "stopped"]);
export type TaskStatus = z.infer<typeof TaskStatusSchema>;

export const TaskStepSchema = z.enum([
  "preparing",
  "working",
  "checking",
  "testing",
  "committing",
  "pushing",
  "opening_pr",
  "finished",
]);
export type TaskStep = z.infer<typeof TaskStepSchema>;

export const TaskRecordSchema = z.object({
  taskId: z.uuid(),
  repo: z.string(),
  github: z.string(),
  baseBranch: z.string(),
  branch: z.string(),
  instruction: z.string(),
  status: TaskStatusSchema,
  step: TaskStepSchema,
  /** The latest Claude Code tool used, e.g. "Edit". */
  lastTool: z.string().optional(),
  startedAt: z.iso.datetime(),
  finishedAt: z.iso.datetime().optional(),
  worktreePath: z.string(),
  baseSha: z.string().optional(),
  summary: z.string().optional(),
  changedFiles: z.array(z.string()).default([]),
  testCommand: z.string().optional(),
  testPassed: z.boolean().optional(),
  testOutput: z.string().optional(),
  commitSha: z.string().optional(),
  prUrl: z.string().optional(),
  costUsd: z.number().optional(),
  error: z.string().optional(),
});
export type TaskRecord = z.infer<typeof TaskRecordSchema>;

const TaskLogSchema = z.object({ tasks: z.array(TaskRecordSchema) });

export class TaskLimitError extends Error {
  constructor() {
    super(`${MAX_CONCURRENT_TASKS} code tasks are already running. Wait for one to finish or stop one, then draft this again.`);
    this.name = "TaskLimitError";
  }
}

export interface StartRequest {
  taskId: string;
  repo: Repo;
  branch: string;
  instruction: string;
}

export interface TaskManagerOptions {
  exec: Exec;
  git: Git;
  runner: ClaudeTaskRunner;
  ghBin: string;
  /** Holds worktrees/ and tasks.json. */
  dir: string;
  timeoutMs: number;
  testTimeoutMs: number;
  maxBudgetUsd: number;
  log: Logger;
  now: () => Date;
  /** Called once a task ends, for a push notification. Never gets private text. */
  onFinish?: (task: TaskRecord) => void;
  /** The environment tasks start from, before secrets are removed. */
  baseEnv?: NodeJS.ProcessEnv;
}

interface Active {
  controller: AbortController;
  done: Promise<void>;
}

const PR_URL = /https:\/\/github\.com\/[^\s/]+\/[^\s/]+\/pull\/\d+/;

export class TaskManager {
  private readonly records = new Map<string, TaskRecord>();
  private readonly active = new Map<string, Active>();
  private loaded: Promise<void> | undefined;
  private saving: Promise<void> = Promise.resolve();

  constructor(private readonly o: TaskManagerOptions) {}

  runningCount(): number {
    return this.active.size;
  }

  async get(taskId: string): Promise<TaskRecord | undefined> {
    await this.load();
    return this.records.get(taskId);
  }

  /** Newest first. */
  async list(limit = 10): Promise<TaskRecord[]> {
    await this.load();
    return [...this.records.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt)).slice(0, limit);
  }

  /** Resolves when the task has ended. For tests and shutdown. */
  async settled(taskId: string): Promise<TaskRecord | undefined> {
    await this.active.get(taskId)?.done;
    return this.get(taskId);
  }

  /**
   * Starts an approved task. Creates the worktree before returning, so a bad
   * repo or branch fails the approval right away; the rest runs in the background.
   */
  async start(request: StartRequest): Promise<TaskRecord> {
    // Reserve the slot before any await, so two approvals at once cannot both pass.
    if (this.active.size >= MAX_CONCURRENT_TASKS) throw new TaskLimitError();
    if (this.active.has(request.taskId)) throw new Error("This task is already running.");
    const controller = new AbortController();
    let finish!: () => void;
    const done = new Promise<void>((resolve) => (finish = resolve));
    this.active.set(request.taskId, { controller, done });

    try {
      await this.load();
      if (this.records.has(request.taskId)) throw new Error("This task already ran. Draft a new one.");
      const { repo, branch } = request;
      assertTaskBranch(branch, repo.baseBranch);
      const worktreePath = path.join(this.o.dir, "worktrees", request.taskId);
      const record: TaskRecord = {
        taskId: request.taskId,
        repo: repo.name,
        github: repo.github,
        baseBranch: repo.baseBranch,
        branch,
        instruction: request.instruction,
        status: "running",
        step: "preparing",
        startedAt: this.o.now().toISOString(),
        worktreePath,
        changedFiles: [],
        ...(repo.testCommand ? { testCommand: repo.testCommand } : {}),
      };
      const snapshot = await this.prepare(repo, branch, worktreePath);
      record.baseSha = snapshot.remoteBase;
      this.records.set(record.taskId, record);
      await this.save();
      void this.run(record, repo, snapshot, controller.signal).finally(() => {
        this.active.delete(record.taskId);
        finish();
      });
      return { ...record };
    } catch (error) {
      this.active.delete(request.taskId);
      finish();
      throw error;
    }
  }

  /** Stops a running task. Its worktree is kept; nothing is pushed. */
  async stop(taskId: string): Promise<TaskRecord> {
    const active = this.active.get(taskId);
    const record = await this.get(taskId);
    if (!record) throw new Error("There is no code task with that id.");
    if (!active) throw new Error(`That task is not running (it is ${record.status}).`);
    active.controller.abort();
    await active.done;
    return { ...(await this.get(taskId))! };
  }

  // ── The run ───────────────────────────────────────────────────────────────

  private async prepare(repo: Repo, branch: string, worktreePath: string) {
    const git = this.o.git;
    const base = repo.baseBranch;
    // Updates only refs/remotes/origin/<base>. Majed's own branches and working copy are left alone.
    await git.run(repo.path, ["fetch", "--no-tags", "origin", `+refs/heads/${base}:refs/remotes/origin/${base}`]);
    const remoteBase = await git.sha(repo.path, `refs/remotes/origin/${base}`);
    if (!remoteBase) throw new Error(`origin has no ${base} branch.`);
    const localBase = await git.sha(repo.path, `refs/heads/${base}`);
    if (await git.sha(repo.path, `refs/heads/${branch}`)) throw new Error(`Branch ${branch} already exists. Draft the task again.`);
    const remoteBranch = await git.run(repo.path, ["ls-remote", "--heads", "origin", `refs/heads/${branch}`]);
    if (remoteBranch) throw new Error(`Branch ${branch} already exists on GitHub. Draft the task again.`);
    await mkdir(path.dirname(worktreePath), { recursive: true });
    await git.run(repo.path, ["worktree", "add", "--no-track", "-b", branch, worktreePath, remoteBase]);
    return { remoteBase, localBase };
  }

  private async run(
    record: TaskRecord,
    repo: Repo,
    snapshot: { remoteBase: string; localBase: string | undefined },
    signal: AbortSignal,
  ): Promise<void> {
    const git = this.o.git;
    const wt = record.worktreePath;
    const ghConfigDir = path.join(this.o.dir, "empty-gh-config", record.taskId);
    try {
      await mkdir(ghConfigDir, { recursive: true });
      const env = sandboxEnv(this.o.baseEnv ?? process.env, ghConfigDir);
      const taskEnv = isolatedGitEnv(env);

      // 1. Claude works in the worktree.
      await this.update(record, { step: "working" });
      const rules = await repoRules(wt);
      // No await between this check and the call, so a stop cannot slip in unseen.
      if (signal.aborted) return await this.end(record, "stopped", { error: "Stopped before it started. Nothing was pushed." });
      const claude = await this.o.runner.run({
        cwd: wt,
        prompt: taskPrompt({ instruction: record.instruction, branch: record.branch, baseBranch: repo.baseBranch }),
        appendSystemPrompt: rules,
        allowedBash: [...(repo.allowedBash ?? []), ...(repo.testCommand ? [`Bash(${repo.testCommand}:*)`] : [])],
        env: taskEnv,
        maxBudgetUsd: this.o.maxBudgetUsd,
        timeoutMs: this.o.timeoutMs,
        signal,
        // Kept in memory only; written with the next real step.
        onStep: (tool) => void (record.lastTool = tool),
      });
      await this.update(record, { costUsd: claude.costUsd });
      if (signal.aborted) return await this.end(record, "stopped", { error: "Stopped before it finished. Nothing was pushed." });
      if (!claude.ok) return await this.end(record, "failed", { error: claude.answer });

      // 2. Main must not have moved, and the worktree must still be on the task branch.
      await this.update(record, { step: "checking" });
      await this.checkMainUntouched(repo, record, snapshot);

      // 3. Commit what Claude changed, as Majed, with a clean message.
      await this.update(record, { step: "committing" });
      const report = parseReport(claude.answer);
      const summary = scrubAttribution(report.summary ?? "");
      // These can run hooks and fsmonitor from the worktree Claude edited (a
      // relative core.hooksPath resolves there), so they get the sandbox: no
      // secrets, and no push works.
      if (await git.run(wt, ["status", "--porcelain"], { env })) {
        await git.run(wt, ["add", "--all"], { env });
        const message = commitMessage(report.commitMessage, record.instruction);
        assertClean("commit message", message);
        // Never --no-verify: the repo's own hooks run too.
        await git.run(wt, ["commit", "--quiet", "-m", message], { env });
      }
      const commits = await git.run(wt, ["rev-list", `${snapshot.remoteBase}..HEAD`]);
      if (!commits) {
        return await this.end(record, "done", {
          summary: summary || "Claude finished without changing anything, so there is no pull request.",
        });
      }
      await this.checkCommits(wt, snapshot.remoteBase);
      const changedFiles = (await git.run(wt, ["diff", "--name-only", `${snapshot.remoteBase}..HEAD`])).split("\n").filter(Boolean);
      const commitSha = await git.run(wt, ["rev-parse", "HEAD"]);
      await this.update(record, { changedFiles, commitSha, ...(summary ? { summary } : {}) });

      // 4. Tests, after the commit so whatever they write is not committed.
      if (repo.testCommand) {
        await this.update(record, { step: "testing" });
        const test = await this.o.exec(repo.testCommand, [], {
          cwd: wt,
          env: taskEnv,
          shell: true,
          timeoutMs: this.o.testTimeoutMs,
          signal,
        });
        if (signal.aborted) return await this.end(record, "stopped", { error: "Stopped while the tests ran. Nothing was pushed." });
        await this.update(record, {
          testPassed: test.code === 0 && !test.timedOut,
          testOutput: tail(`${test.stdout}\n${test.stderr}`.trim(), 4_000),
        });
      }

      // 5. Check again, then push only the task branch. The test command ran
      // after the commits were checked and could have added or changed one.
      await this.checkMainUntouched(repo, record, snapshot);
      await this.checkCommits(wt, snapshot.remoteBase);
      if ((await git.run(wt, ["rev-parse", "HEAD"])) !== commitSha) {
        throw new MainGuardError(`${record.branch} changed after its commits were checked. Nothing was pushed.`);
      }
      // The pull request's title and description are checked before the push,
      // so a refusal really does leave nothing on GitHub.
      const title = prTitle(report.prTitle, record);
      const body = prBody(record, summary);
      assertClean("pull request title", title);
      assertCleanBody(record, summary);
      await this.update(record, { step: "pushing" });
      assertTaskBranch(record.branch, repo.baseBranch);
      const ref = `refs/heads/${record.branch}`;
      // A stop approved after Claude finished still means nothing is pushed.
      if (signal.aborted) return await this.end(record, "stopped", { error: "Stopped before the push. Nothing was pushed." });
      // The push needs the runner's credentials, so it runs no hooks at all.
      await git.run(wt, ["-c", "core.hooksPath=/dev/null", "push", "--porcelain", "origin", `${ref}:${ref}`]);

      // 6. Open the pull request. Never merge.
      await this.update(record, { step: "opening_pr" });
      if (signal.aborted) {
        return await this.end(record, "stopped", {
          error: `Stopped after ${record.branch} was pushed, so the branch is on GitHub, but no pull request was opened.`,
        });
      }
      const pr = await this.o.exec(
        this.o.ghBin,
        ["pr", "create", "--repo", repo.github, "--base", repo.baseBranch, "--head", record.branch, "--title", title, "--body-file", "-"],
        { cwd: wt, env: runnerEnv(this.o.baseEnv ?? process.env), input: body, timeoutMs: 120_000 },
      );
      const prUrl = PR_URL.exec(pr.stdout)?.[0];
      if (pr.code !== 0 || !prUrl) {
        const why = pr.stderr.trim().split("\n").at(-1) ?? "";
        return await this.end(record, "failed", {
          error: `Pushed ${record.branch}, but could not open the pull request${why ? `: ${why}` : ""}.`,
        });
      }

      await this.end(record, "done", { prUrl });
      // Keep the branch, drop the worktree: the PR has everything.
      await git.run(repo.path, ["worktree", "remove", "--force", wt]).catch(() => undefined);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await this.end(record, signal.aborted ? "stopped" : "failed", { error: message });
    } finally {
      await rm(ghConfigDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private async checkMainUntouched(
    repo: Repo,
    record: TaskRecord,
    snapshot: { remoteBase: string; localBase: string | undefined },
  ): Promise<void> {
    const git = this.o.git;
    const localBase = await git.sha(repo.path, `refs/heads/${repo.baseBranch}`);
    if (localBase !== snapshot.localBase) {
      throw new MainGuardError(`${repo.baseBranch} moved in your clone while the task ran. Nothing was pushed; check ${repo.path}.`);
    }
    const head = await git.run(record.worktreePath, ["symbolic-ref", "--quiet", "HEAD"]).catch(() => "");
    if (head !== `refs/heads/${record.branch}`) {
      throw new MainGuardError(`The worktree left ${record.branch}. Nothing was pushed.`);
    }
    // Code the task ran can get around the sandbox and push with the system
    // credential helper, so the base branch on GitHub is checked as well.
    const ref = `refs/heads/${repo.baseBranch}`;
    const listing = await git.run(repo.path, ["ls-remote", "origin", ref]);
    const remoteBase = listing.split("\n").map((line) => line.split("\t")).find(([, name]) => name === ref)?.[0] ?? "";
    if (remoteBase !== snapshot.remoteBase) {
      const was = snapshot.remoteBase.slice(0, 7);
      const now = remoteBase ? remoteBase.slice(0, 7) : "deleted";
      throw new MainGuardError(
        `${repo.baseBranch} on GitHub moved while the task ran (${was} to ${now}): check it now. It may be a merged pull request or someone's push, or code the task ran. Nothing was pushed.`,
      );
    }
  }

  /** Every commit on the branch is authored by Majed's configured identity and has no AI trailers. */
  private async checkCommits(wt: string, base: string): Promise<void> {
    const git = this.o.git;
    const email = await git.run(wt, ["config", "user.email"]);
    const log = await git.run(wt, ["log", "--format=%ae%x00%ce%x00%B%x1e", `${base}..HEAD`]);
    for (const entry of log.split("\x1e").map((e) => e.trim()).filter(Boolean)) {
      const [author = "", committer = "", message = ""] = entry.split("\x00");
      if (author !== email || committer !== email) {
        throw new AuthorshipError("commit author", [`a commit by ${author} instead of your own identity`]);
      }
      const problems = attributionProblems(message);
      if (problems.length > 0) throw new AuthorshipError("commit message", problems);
    }
  }

  // ── State ─────────────────────────────────────────────────────────────────

  private async update(record: TaskRecord, patch: Partial<TaskRecord>): Promise<void> {
    Object.assign(record, patch);
    await this.save();
  }

  private async end(record: TaskRecord, status: Exclude<TaskStatus, "running">, patch: Partial<TaskRecord>): Promise<void> {
    await this.update(record, { ...patch, status, step: "finished", finishedAt: this.o.now().toISOString() });
    // Repo, branch and outcome only: never the instruction or Claude's text.
    this.o.log.info("code task ended", { taskId: record.taskId, repo: record.repo, status, prUrl: record.prUrl });
    try {
      this.o.onFinish?.({ ...record });
    } catch {
      // A failed notification must not change the task's result.
    }
  }

  private get file(): string {
    return path.join(this.o.dir, "tasks.json");
  }

  private load(): Promise<void> {
    this.loaded ??= (async () => {
      let text: string;
      try {
        text = await readFile(this.file, "utf8");
      } catch {
        return;
      }
      const parsed = TaskLogSchema.safeParse(safeJson(text));
      if (!parsed.success) {
        this.o.log.warn("code-tasks: tasks.json is not valid; starting with an empty task list");
        return;
      }
      for (const task of parsed.data.tasks) {
        // A task that was running when the brain stopped is not running now.
        if (task.status === "running" && !this.active.has(task.taskId)) {
          task.status = "failed";
          task.step = "finished";
          task.error = "The brain restarted while this task was running. Its worktree is kept; nothing was pushed after the restart.";
        }
        this.records.set(task.taskId, task);
      }
    })();
    return this.loaded;
  }

  /** Writes are queued and atomic, so a crash never leaves half a file. */
  private save(): Promise<void> {
    const write = async (): Promise<void> => {
      await mkdir(this.o.dir, { recursive: true });
      const tmp = `${this.file}.${randomUUID()}.tmp`;
      const tasks = [...this.records.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt)).slice(0, 200);
      await writeFile(tmp, JSON.stringify({ tasks }, null, 2), { mode: 0o600 });
      await rename(tmp, this.file);
    };
    this.saving = this.saving.then(write, write);
    return this.saving;
  }
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The repo's CLAUDE.md, if it has one, so the task follows the repo's own rules. */
async function repoRules(worktree: string): Promise<string> {
  try {
    const text = await readFile(path.join(worktree, "CLAUDE.md"), "utf8");
    return `This repo's own rules, from its CLAUDE.md:\n\n${text.slice(0, 40_000)}`;
  } catch {
    return "";
  }
}

function prTitle(proposed: string | undefined, record: TaskRecord): string {
  const clean = (text: string): string => scrubAttribution(text).split("\n")[0]?.trim().slice(0, 120) ?? "";
  return clean(proposed ?? "") || clean(record.instruction) || `Code task ${record.branch}`;
}

/**
 * Before the push: a changed file named like an AI trailer is refused outright, and the whole description,
 * file list included, must be clean. Files that only name a tool (CLAUDE.md) are left out of the list by prBody.
 */
function assertCleanBody(record: TaskRecord, summary: string): void {
  for (const file of record.changedFiles) {
    const problems = filePathProblems(file);
    if (problems.length > 0) throw new AuthorshipError("list of changed files", problems);
  }
  assertClean("pull request description", prBody(record, summary));
}

function prBody(record: TaskRecord, summary: string): string {
  // The description never mentions Claude or AI, not even as a file name (CLAUDE.md, .claude/): such files are counted, not named.
  const nameable = record.changedFiles.filter((f) => !/[`\n\r]/.test(f) && attributionProblems(f).length === 0);
  const unnamed = record.changedFiles.length - nameable.length;
  const files = nameable.slice(0, 50).map((f) => `- \`${f}\``);
  if (nameable.length > 50) files.push(`- …and ${nameable.length - 50} more`);
  if (unnamed > 0) files.push(`- ${unnamed} more changed ${unnamed === 1 ? "file" : "files"}, not named here (see the diff)`);
  const tests =
    record.testCommand === undefined
      ? "No test command is set for this repo."
      : [
          `\`${record.testCommand}\`: ${record.testPassed ? "passed" : "failed"}`,
          "",
          "<details><summary>Output</summary>",
          "",
          "```",
          scrubAttribution(record.testOutput ?? "").replaceAll("```", "ʼʼʼ"),
          "```",
          "",
          "</details>",
        ].join("\n");
  return [
    summary || "No summary.",
    "",
    "## Task",
    "",
    scrubAttribution(record.instruction) || "(see branch name)",
    "",
    "## Changes",
    "",
    ...files,
    "",
    "## Tests",
    "",
    tests,
  ].join("\n");
}
