/**
 * Claude Code tasks in Majed's repos.
 *
 *   code_task_start   draft: runs only after approval
 *   code_task_status  read
 *   code_task_result  read (untrusted: Claude's summary and the test output)
 *   code_task_stop    draft: the contract has read and draft tools only, so
 *                     stopping a run is one more approval tap
 *
 * See docs/PLAN.md, "Claude Code tasks in my repos".
 */
import { randomUUID } from "node:crypto";
import { access } from "node:fs/promises";
import {
  defineDraftTool,
  defineReadTool,
  type DoctorCheck,
  type HostServices,
  type ToolPackage,
  type ToolPackageFactory,
} from "@assistant/mcp-server";
import { z } from "zod";
import { createClaudeTaskRunner, type ClaudeTaskRunner } from "./claude-runner.js";
import { loadRepos, loadSettings, MAX_CONCURRENT_TASKS, type Repo, type Settings } from "./config.js";
import { exec as realExec, type Exec } from "./exec.js";
import { assertTaskBranch, BRANCH_PATTERN, branchFor, Git, runnerEnv } from "./git.js";
import { TaskManager, TaskStatusSchema, TaskStepSchema, type TaskRecord } from "./tasks.js";

export { TaskManager, type TaskRecord } from "./tasks.js";
export { MAX_CONCURRENT_TASKS } from "./config.js";

export interface CodeTasksDeps {
  exec?: Exec;
  runner?: ClaudeTaskRunner;
  /** Share one manager between packages, e.g. in tests. */
  manager?: TaskManager;
  baseEnv?: NodeJS.ProcessEnv;
  onFinish?: (task: TaskRecord) => void;
}

const StartPayload = z.object({
  taskId: z.uuid(),
  repo: z.string(),
  github: z.string(),
  baseBranch: z.string(),
  /** Editable on the approval card, but only to another assistant/… name. */
  branch: z.string().regex(BRANCH_PATTERN, "the branch must start with assistant/"),
  instruction: z.string().min(1).max(8_000),
  testCommand: z.string().optional(),
});

const StatusEntry = z.object({
  taskId: z.uuid(),
  repo: z.string(),
  branch: z.string(),
  status: TaskStatusSchema,
  step: TaskStepSchema,
  lastTool: z.string().optional(),
  startedAt: z.string(),
  finishedAt: z.string().optional(),
  prUrl: z.string().optional(),
});

const ResultOutput = z.object({
  taskId: z.uuid(),
  repo: z.string(),
  github: z.string(),
  branch: z.string(),
  status: TaskStatusSchema,
  summary: z.string().optional(),
  changedFiles: z.array(z.string()),
  testCommand: z.string().optional(),
  testPassed: z.boolean().optional(),
  testOutput: z.string().optional(),
  prUrl: z.string().optional(),
  costUsd: z.number().optional(),
  error: z.string().optional(),
  /** Kept when a task fails or is stopped, for a look at what it did. */
  worktreePath: z.string().optional(),
});

function pick<T extends object, K extends keyof T>(obj: T, keys: readonly K[]): Pick<T, K> {
  const out = {} as Pick<T, K>;
  for (const key of keys) if (obj[key] !== undefined) out[key] = obj[key];
  return out;
}

export function createCodeTasksPackage(host: HostServices, deps: CodeTasksDeps = {}): ToolPackage {
  return createCodeTasks(host, deps).pkg;
}

/** The package and the task manager behind it. */
export function createCodeTasks(host: HostServices, deps: CodeTasksDeps = {}): { pkg: ToolPackage; manager: TaskManager } {
  const settings = loadSettings(host);
  const exec = deps.exec ?? realExec;
  const baseEnv = deps.baseEnv ?? process.env;
  const git = new Git(exec, settings.gitBin, runnerEnv(baseEnv));
  const manager =
    deps.manager ??
    new TaskManager({
      exec,
      git,
      runner: deps.runner ?? createClaudeTaskRunner({ bin: settings.claudeBin, model: settings.claudeModel }),
      ghBin: settings.ghBin,
      dir: settings.dir,
      timeoutMs: settings.timeoutMs,
      testTimeoutMs: settings.testTimeoutMs,
      maxBudgetUsd: settings.maxBudgetUsd,
      log: host.log,
      now: () => host.now(),
      baseEnv,
      ...(deps.onFinish ? { onFinish: deps.onFinish } : {}),
    });

  const findRepo = async (name: string): Promise<Repo> => {
    const repos = await loadRepos(settings.reposFile);
    const exact = repos.find((r) => r.name === name);
    if (exact) return exact;
    // Qwen writes what Majed said: "kaguos" or "Kagu OS" for kagu-os (11 Dec). Case, spaces, dashes and
    // underscores are ignored, nothing else: "kagu" is still not kagu-os.
    const loose = (s: string) => s.toLowerCase().replace(/[\s_-]+/g, "");
    const matches = repos.filter((r) => loose(r.name) === loose(name));
    if (matches.length === 1) return matches[0]!;
    if (matches.length > 1) throw new Error(`"${name}" could be ${matches.map((r) => r.name).join(" or ")}. Ask Majed which one.`);
    const known = repos.map((r) => r.name).join(", ") || "none yet";
    throw new Error(`"${name}" is not in the code-task repo list (${known}).`);
  };

  const minutes = Math.round(settings.timeoutMs / 60_000);

  const start = defineDraftTool({
    name: "code_task_start",
    description:
      "Drafts a coding task for headless Claude Code in one of Majed's repos. After Majed approves, it works in a new git worktree on an assistant/… branch, runs the tests, pushes that branch and opens a pull request. It never touches or pushes to main and never merges. Use code_task_status and code_task_result to follow it.",
    audience: "owner",
    privacy: "standard",
    input: z.object({
      repo: z.string().min(1).describe("A repo name from Majed's code-task repo list, e.g. touchpadel"),
      instruction: z.string().min(1).max(8_000).describe("What to do, with enough detail to work alone"),
      branchName: z.string().max(60).optional().describe("A few words for the branch name; optional"),
    }),
    payload: StartPayload,
    result: z.object({ taskId: z.uuid(), repo: z.string(), branch: z.string(), status: TaskStatusSchema }),
    prepare: async (input) => {
      const repo = await findRepo(input.repo);
      const taskId = randomUUID();
      const branch = branchFor(input.branchName || input.instruction, taskId);
      assertTaskBranch(branch, repo.baseBranch);
      return {
        taskId,
        repo: repo.name,
        github: repo.github,
        baseBranch: repo.baseBranch,
        branch,
        instruction: input.instruction,
        ...(repo.testCommand ? { testCommand: repo.testCommand } : {}),
      };
    },
    preview: (p) => ({
      title: `Code task in ${p.repo}: ${p.instruction.split("\n")[0]!.slice(0, 150)}`,
      body: p.instruction,
      fields: [
        { label: "Repo", value: p.github },
        { label: "Branch", value: p.branch },
        { label: "Pull request into", value: `${p.baseBranch} (never pushed to, never merged)` },
        { label: "Tests", value: p.testCommand ?? "none set for this repo" },
        { label: "Limits", value: `${minutes} minutes, at most ${MAX_CONCURRENT_TASKS} tasks at once, no deploys or secrets` },
      ],
    }),
    execute: async (p) => {
      // Resolve the repo again: an edited payload can only name a repo on the list, as listed.
      const repo = await findRepo(p.repo);
      if (repo.github !== p.github || repo.baseBranch !== p.baseBranch || repo.testCommand !== p.testCommand) {
        throw new Error("The repo list changed since this task was drafted. Draft it again.");
      }
      const task = await manager.start({ taskId: p.taskId, repo, branch: p.branch, instruction: p.instruction });
      return { taskId: task.taskId, repo: task.repo, branch: task.branch, status: task.status };
    },
  });

  const status = defineReadTool({
    name: "code_task_status",
    description:
      "Shows whether code tasks are running, done, failed or stopped, with the latest step and the PR link once there is one. Without a taskId it lists the recent tasks.",
    audience: "admin",
    privacy: "standard",
    untrusted: false,
    egress: false,
    input: z.object({ taskId: z.uuid().optional() }),
    output: z.object({ running: z.number().int(), limit: z.number().int(), tasks: z.array(StatusEntry) }),
    run: async (input) => {
      const tasks = input.taskId ? [await manager.get(input.taskId)] : await manager.list(10);
      if (tasks[0] === undefined && input.taskId) throw new Error("There is no code task with that id.");
      return {
        running: manager.runningCount(),
        limit: MAX_CONCURRENT_TASKS,
        tasks: tasks
          .filter((t): t is TaskRecord => t !== undefined)
          .map((t) => pick(t, ["taskId", "repo", "branch", "status", "step", "lastTool", "startedAt", "finishedAt", "prUrl"])),
      };
    },
  });

  const result = defineReadTool({
    name: "code_task_result",
    description:
      "The outcome of a code task: summary, changed files, test result and output, PR link, or why it failed.",
    audience: "admin",
    privacy: "standard",
    // Claude's summary and the test output come from the repo and the run, not from Majed.
    untrusted: true,
    egress: false,
    input: z.object({ taskId: z.uuid() }),
    output: ResultOutput,
    run: async (input) => {
      const task = await manager.get(input.taskId);
      if (!task) throw new Error("There is no code task with that id.");
      return {
        ...pick(task, [
          "taskId", "repo", "github", "branch", "status", "summary", "changedFiles", "testCommand",
          "testPassed", "testOutput", "prUrl", "costUsd", "error",
        ]),
        changedFiles: task.changedFiles,
        ...(task.status === "failed" || task.status === "stopped" ? { worktreePath: task.worktreePath } : {}),
      };
    },
  });

  const stop = defineDraftTool({
    name: "code_task_stop",
    description: "Drafts stopping a running code task that is going the wrong way. Nothing is pushed; the worktree is kept.",
    audience: "owner",
    privacy: "standard",
    input: z.object({ taskId: z.uuid() }),
    payload: z.object({ taskId: z.uuid(), repo: z.string(), branch: z.string() }),
    result: z.object({ taskId: z.uuid(), status: TaskStatusSchema }),
    prepare: async (input) => {
      const task = await manager.get(input.taskId);
      if (!task) throw new Error("There is no code task with that id.");
      if (task.status !== "running") throw new Error(`That task is not running (it is ${task.status}).`);
      return { taskId: task.taskId, repo: task.repo, branch: task.branch };
    },
    preview: (p) => ({
      title: `Stop the code task in ${p.repo}`,
      body: `Stops the run on ${p.branch}. Nothing more is pushed and no pull request is opened; if the branch was already pushed, it stays on GitHub. The worktree is kept.`,
    }),
    execute: async (p) => {
      const task = await manager.stop(p.taskId);
      return { taskId: task.taskId, status: task.status };
    },
  });

  return {
    manager,
    pkg: {
      name: "code-tasks",
      tools: [start, status, result, stop],
      doctor: doctorChecks(settings, exec, baseEnv),
    },
  };
}

export const createToolPackage: ToolPackageFactory = (host) => createCodeTasksPackage(host);

// ── pnpm run doctor ─────────────────────────────────────────────────────────────

function doctorChecks(settings: Settings, exec: Exec, baseEnv: NodeJS.ProcessEnv): DoctorCheck[] {
  const env = runnerEnv(baseEnv);
  const firstLine = (text: string): string => text.trim().split("\n")[0]?.slice(0, 200) ?? "";
  return [
    {
      name: "Claude Code installed",
      run: async () => {
        const r = await exec(settings.claudeBin, ["--version"], { env, timeoutMs: 15_000 }).catch(() => undefined);
        return r?.code === 0
          ? { status: "ok", detail: `Claude Code ${firstLine(r.stdout)}` }
          : { status: "fail", detail: `${settings.claudeBin} not found`, fix: "install Claude Code, or set CODE_TASKS_CLAUDE_BIN" };
      },
    },
    {
      name: "GitHub CLI signed in",
      run: async () => {
        const r = await exec(settings.ghBin, ["auth", "status", "--hostname", "github.com"], { env, timeoutMs: 15_000 }).catch(
          () => undefined,
        );
        if (!r) return { status: "fail", detail: `${settings.ghBin} not found`, fix: "run: brew install gh" };
        return r.code === 0
          ? { status: "ok", detail: "gh is signed in to github.com" }
          : { status: "fail", detail: "gh is not signed in to github.com", fix: "run: gh auth login" };
      },
    },
    {
      name: "repo list",
      run: async () => {
        let repos: Repo[];
        try {
          repos = await loadRepos(settings.reposFile);
        } catch (error) {
          return { status: "fail", detail: firstLine(error instanceof Error ? error.message : String(error)), fix: `fix ${settings.reposFile}` };
        }
        if (repos.length === 0) {
          return {
            status: "fail",
            detail: `no repos listed in ${settings.reposFile}`,
            fix: "add your repos to that file; see packages/tools-code-tasks/README.md",
          };
        }
        const broken: string[] = [];
        for (const repo of repos) {
          const ok =
            (await access(repo.path).then(() => true, () => false)) &&
            (await exec(settings.gitBin, ["-C", repo.path, "remote", "get-url", "origin"], { env, timeoutMs: 15_000 })
              .then((r) => r.code === 0)
              .catch(() => false));
          if (!ok) broken.push(repo.name);
        }
        return broken.length === 0
          ? { status: "ok", detail: `${repos.length} repo${repos.length === 1 ? "" : "s"}: ${repos.map((r) => r.name).join(", ")}`.slice(0, 300) }
          : { status: "fail", detail: `not a git clone with an origin: ${broken.join(", ")}`.slice(0, 300), fix: `fix the paths in ${settings.reposFile}` };
      },
    },
  ];
}
