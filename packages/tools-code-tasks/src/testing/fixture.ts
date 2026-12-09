/**
 * A real git setup for tests: a bare "origin" with main, and a clone with
 * main checked out, standing in for Majed's repo. Plus the package wired to
 * fake `claude` and fake `gh` binaries, and a gateway in front of it.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { InMemoryDraftStore, ToolGateway, type Draft } from "@assistant/mcp-server";
import { fakeContext, fakeHost, OWNER } from "@assistant/mcp-server/testing";
import type { ClaudeTaskRunner } from "../claude-runner.js";
import { exec as realExec, type Exec } from "../exec.js";
import { createCodeTasks } from "../index.js";

const here = path.dirname(fileURLToPath(import.meta.url));
export const FAKE_CLAUDE = path.join(here, "fake-claude.mjs");
export const FAKE_GH = path.join(here, "fake-gh.mjs");
chmodSync(FAKE_CLAUDE, 0o755);
chmodSync(FAKE_GH, 0o755);

/** Keeps the machine's own git config (hooks, signing, identity) out of the tests. */
export const ISOLATED_GIT = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
export const OWNER_EMAIL = "owner@example.com";

export interface RepoFixture {
  root: string;
  origin: string;
  clone: string;
  git(cwd: string, ...args: string[]): string;
  /** The commit a ref points at, or "" when it does not exist. */
  sha(cwd: string, ref: string): string;
  cleanup(): void;
}

export function makeRepoFixture(): RepoFixture {
  const root = mkdtempSync(path.join(tmpdir(), "code-tasks-test-"));
  const origin = path.join(root, "origin.git");
  const clone = path.join(root, "clone");
  const env = { ...process.env, ...ISOLATED_GIT };
  const git = (cwd: string, ...args: string[]): string =>
    execFileSync("git", ["-C", cwd, ...args], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const sha = (cwd: string, ref: string): string => {
    try {
      return git(cwd, "rev-parse", "--verify", "--quiet", ref);
    } catch {
      return "";
    }
  };
  git(root, "init", "-q", "--bare", "-b", "main", origin);
  git(root, "init", "-q", "-b", "main", clone);
  git(clone, "config", "user.name", "Test Owner");
  git(clone, "config", "user.email", OWNER_EMAIL);
  git(clone, "config", "commit.gpgsign", "false");
  writeFileSync(path.join(clone, "README.md"), "# demo\n");
  writeFileSync(path.join(clone, "CLAUDE.md"), "Use tabs. Run the tests before you finish.\n");
  git(clone, "add", "--all");
  git(clone, "commit", "-q", "-m", "chore: first commit");
  git(clone, "remote", "add", "origin", origin);
  git(clone, "push", "-q", "-u", "origin", "main");
  return { root, origin, clone, git, sha, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

export interface TaskSetupOptions {
  mode?: string;
  ghMode?: string;
  runner?: ClaudeTaskRunner;
  testCommand?: string;
  /** Awaited before each command the package runs, e.g. to stop the task at an exact point. */
  beforeExec?: (call: string[]) => void | Promise<void>;
}

export function setupTasks(options: TaskSetupOptions = {}) {
  const fx = makeRepoFixture();
  const dataDir = path.join(fx.root, "data");
  const reposFile = path.join(fx.root, "repos.json");
  const claudeRecord = path.join(fx.root, "claude.json");
  const ghRecord = path.join(fx.root, "gh.jsonl");
  writeFileSync(
    reposFile,
    JSON.stringify({
      repos: [
        {
          name: "demo",
          path: fx.clone,
          github: "majed/demo",
          baseBranch: "main",
          ...(options.testCommand ? { testCommand: options.testCommand } : {}),
        },
      ],
    }),
  );
  const baseEnv: NodeJS.ProcessEnv = {
    ...process.env,
    ...ISOLATED_GIT,
    FAKE_CLAUDE_MODE: options.mode ?? "edit",
    FAKE_CLAUDE_RECORD: claudeRecord,
    FAKE_GH_RECORD: ghRecord,
    FAKE_GH_MODE: options.ghMode ?? "ok",
    GITHUB_TOKEN: "ghp_must_not_reach_the_task",
    ANTHROPIC_API_KEY: "sk-ant-must-not-reach-the-task",
  };
  const calls: string[][] = [];
  const exec: Exec = async (cmd, args, opts) => {
    calls.push([cmd, ...args]);
    await options.beforeExec?.([cmd, ...args]);
    return realExec(cmd, args, opts);
  };
  const host = fakeHost({
    dataDir,
    envVars: { CODE_TASKS_REPOS_FILE: reposFile, CODE_TASKS_CLAUDE_BIN: FAKE_CLAUDE, CODE_TASKS_GH_BIN: FAKE_GH },
  });
  const { pkg, manager } = createCodeTasks(host, { exec, baseEnv, ...(options.runner ? { runner: options.runner } : {}) });
  const gateway = new ToolGateway({ packages: [pkg], store: new InMemoryDraftStore() });

  const draftTask = async (instruction = "Add a CHANGE.md file", input: Record<string, unknown> = {}): Promise<Draft> => {
    const result = await gateway.call("code_task_start", { repo: "demo", instruction, ...input }, fakeContext());
    if (!result.ok || result.kind !== "draft") throw new Error(`expected a draft, got ${JSON.stringify(result)}`);
    return result.draft;
  };

  /** Drafts, approves as the owner and waits for the task to end. */
  const runTask = async (instruction?: string) => {
    const draft = await draftTask(instruction);
    const approved = await gateway.approve(draft.id, OWNER, draft.payloadHash);
    const taskId = (approved.result as { taskId: string } | undefined)?.taskId;
    if (approved.status !== "executed" || !taskId) throw new Error(`approval failed: ${approved.error ?? approved.status}`);
    const task = await manager.settled(taskId);
    if (!task) throw new Error("task vanished");
    return task;
  };

  const ghCalls = (): Array<{ args: string[]; stdin: string }> =>
    existsSync(ghRecord)
      ? readFileSync(ghRecord, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as { args: string[]; stdin: string })
      : [];
  const claudeCall = (): { args: string[]; stdin: string; cwd: string; env: Record<string, string | undefined>; git: Array<{ args: string[]; code: number }> } | undefined =>
    existsSync(claudeRecord) ? JSON.parse(readFileSync(claudeRecord, "utf8")) : undefined;

  return { fx, host, pkg, manager, gateway, calls, dataDir, reposFile, draftTask, runTask, ghCalls, claudeCall };
}
