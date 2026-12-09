/**
 * Git, and the guards that keep tasks away from main.
 *
 * What the runner itself does in Majed's clone: fetch the base branch into
 * its remote-tracking ref, add and remove worktrees, read refs and config.
 * Nothing that changes his working copy or any local branch he has. It only
 * pushes one branch, `assistant/…`, by an explicit refspec, never with
 * --force, and never the base branch.
 */
import type { Exec } from "./exec.js";

export const BRANCH_PREFIX = "assistant/";
export const BRANCH_PATTERN = /^assistant\/[a-z0-9][a-z0-9-]{0,60}$/;
const PROTECTED = new Set(["main", "master", "trunk", "develop", "production", "release", "HEAD"]);

export class MainGuardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MainGuardError";
  }
}

/** A task branch is `assistant/<slug>` and is never the base branch or any usual protected name. */
export function assertTaskBranch(branch: string, baseBranch: string): void {
  if (!BRANCH_PATTERN.test(branch)) {
    throw new MainGuardError(`"${branch}" is not a task branch; task branches look like assistant/fix-booking-time.`);
  }
  const bare = branch.slice(BRANCH_PREFIX.length);
  if (branch === baseBranch || bare === baseBranch || PROTECTED.has(bare)) {
    throw new MainGuardError(`Refusing to use "${branch}": tasks never work on ${baseBranch} or main.`);
  }
}

/** assistant/<words from the instruction>-<short id>. */
export function branchFor(text: string, taskId: string): string {
  const slug = text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .split("-")
    .filter(Boolean)
    .slice(0, 6)
    .join("-")
    .slice(0, 40)
    .replace(/-+$/g, "");
  const id = taskId.replace(/-/g, "").slice(0, 6);
  return `${BRANCH_PREFIX}${slug ? `${slug}-` : "task-"}${id}`;
}

export class GitError extends Error {
  constructor(args: readonly string[], stderr: string) {
    const last = stderr.trim().split("\n").at(-1) ?? "";
    super(`git ${args.slice(0, 2).join(" ")} failed${last ? `: ${last}` : ""}`);
    this.name = "GitError";
  }
}

/**
 * The runner's own git never runs a core.fsmonitor program: one written into
 * the repo's config by the task would otherwise run as the runner.
 */
const NO_FSMONITOR = ["-c", "core.fsmonitor=false"] as const;

export class Git {
  constructor(
    private readonly exec: Exec,
    private readonly bin: string,
    private readonly env: NodeJS.ProcessEnv = runnerEnv(),
  ) {}

  /** `env` replaces the runner's environment for this one command, e.g. the sandbox for commands that run hooks. */
  async run(cwd: string, args: readonly string[], options: { env?: NodeJS.ProcessEnv } = {}): Promise<string> {
    const result = await this.exec(this.bin, ["-C", cwd, ...NO_FSMONITOR, ...args], { env: options.env ?? this.env, timeoutMs: 120_000 });
    if (result.code !== 0) throw new GitError(args, result.stderr);
    return result.stdout.trim();
  }

  /** The commit a ref points at, or undefined when it does not exist. */
  async sha(cwd: string, ref: string): Promise<string | undefined> {
    const result = await this.exec(this.bin, ["-C", cwd, ...NO_FSMONITOR, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`], {
      env: this.env,
      timeoutMs: 30_000,
    });
    return result.code === 0 ? result.stdout.trim() : undefined;
  }
}

/** The environment for the runner's own git and gh commands. */
export function runnerEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  // When the brain was started from a Claude Code session, do not look like a nested one.
  const { CLAUDECODE: _a, CLAUDE_CODE_ENTRYPOINT: _b, ...env } = base;
  return { ...env, GIT_TERMINAL_PROMPT: "0" };
}

const SECRET_NAME = /(TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH|COOKIE|KEY)/i;

/** URL prefixes rewritten for push so that any push from inside a task fails. */
const PUSH_PREFIXES = ["https://", "http://", "ssh://", "git://", "git@", "file://", "/", "."];
export const BLOCKED_PUSH_URL = "push-blocked-in-code-task://";

/**
 * The environment Claude and the test command run in. No secrets, no GitHub
 * login, and git configured so that every push fails: the runner pushes, the
 * task never does.
 */
export function sandboxEnv(base: NodeJS.ProcessEnv, ghConfigDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(runnerEnv(base))) {
    if (SECRET_NAME.test(name) || /^GIT_CONFIG_(COUNT|KEY_|VALUE_|PARAMETERS)/.test(name)) continue;
    env[name] = value;
  }
  env.GH_CONFIG_DIR = ghConfigDir;
  env.GIT_ASKPASS = "/usr/bin/false";
  env.SSH_ASKPASS = "/usr/bin/false";
  env.GIT_SSH_COMMAND = "/usr/bin/false";
  const config: Array<[string, string]> = PUSH_PREFIXES.map((prefix) => [`url.${BLOCKED_PUSH_URL}.pushInsteadOf`, prefix]);
  config.push(["credential.helper", ""]);
  env.GIT_CONFIG_COUNT = String(config.length);
  config.forEach(([key, value], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = key;
    env[`GIT_CONFIG_VALUE_${i}`] = value;
  });
  return env;
}

/**
 * For code the task runs (Claude and the test command): no system or global
 * git config, so no credential helper or other settings from them. This only
 * stops code that keeps the environment it was given; code that unsets these
 * or reads absolute paths gets around it. Real prevention needs an OS sandbox.
 * The runner's own commit keeps the global config, where Majed's identity is.
 */
export function isolatedGitEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
}
