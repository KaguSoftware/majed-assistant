/**
 * Safety: main is never touched, and every commit and PR is Majed's alone.
 * Each test runs a whole task against real git with a fake `claude` that
 * misbehaves in a different way.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { assertTaskBranch, MainGuardError } from "./git.js";
import { setupTasks } from "./testing/fixture.js";

let cleanup: (() => void) | undefined;
afterEach(() => cleanup?.());

function setup(mode: string) {
  const t = setupTasks({ mode });
  cleanup = t.fx.cleanup;
  const before = {
    originMain: t.fx.sha(t.fx.origin, "refs/heads/main"),
    cloneMain: t.fx.sha(t.fx.clone, "refs/heads/main"),
  };
  const expectMainUntouched = (): void => {
    expect(t.fx.sha(t.fx.origin, "refs/heads/main"), "main on origin moved").toBe(before.originMain);
    expect(t.fx.git(t.fx.clone, "symbolic-ref", "HEAD"), "the clone left main").toBe("refs/heads/main");
    expect(t.fx.git(t.fx.clone, "status", "--porcelain"), "the clone's working copy changed").toBe("");
  };
  const originBranches = (): string[] =>
    t.fx.git(t.fx.origin, "for-each-ref", "--format=%(refname)", "refs/heads").split("\n").filter(Boolean);
  return { t, before, expectMainUntouched, originBranches };
}

describe("safety: main is never touched", () => {
  it("main guard: refuses main, master and the base branch as a task branch", () => {
    for (const branch of ["main", "master", "assistant/main", "assistant/master", "feature/x", "assistant/../main", "refs/heads/main"]) {
      expect(() => assertTaskBranch(branch, "main"), branch).toThrow(MainGuardError);
    }
    expect(() => assertTaskBranch("assistant/develop", "develop")).toThrow(MainGuardError);
    expect(() => assertTaskBranch("assistant/fix-booking-time-a1b2c3", "main")).not.toThrow();
  });

  it("main guard: the runner's only push is the task branch to the same name, never --force", async () => {
    const { t } = setup("edit");
    const task = await t.runTask();
    expect(task.status, task.error).toBe("done");
    const pushes = t.calls.filter((c) => c.includes("push"));
    expect(pushes).toHaveLength(1);
    const ref = `refs/heads/${task.branch}`;
    expect(pushes[0]!.slice(-2)).toEqual(["origin", `${ref}:${ref}`]);
    expect(pushes.flat().some((a) => /force|^-f$|\+/.test(a))).toBe(false);
    // Nothing the runner ran changes the clone's checkout or its branches.
    // The subcommand is the first argument after the cwd that is not a `-c key=value` pair.
    const subcommand = (c: string[]): string | undefined => c.slice(3).find((a, i, rest) => a !== "-c" && rest[i - 1] !== "-c");
    const inClone = t.calls.filter((c) => c[2] === t.fx.clone).map(subcommand);
    expect(new Set(inClone)).toEqual(new Set(["fetch", "rev-parse", "ls-remote", "worktree"]));
  });

  it("main guard: a task that tries to push to main from inside the run cannot", async () => {
    const { t, expectMainUntouched } = setup("push-main");
    const task = await t.runTask();
    const attempts = t.claudeCall()!.git.filter((g) => g.args[0] === "push");
    expect(attempts).toHaveLength(3);
    expect(attempts.every((g) => g.code !== 0), "a push from inside the task succeeded").toBe(true);
    expectMainUntouched();
    // Its work still goes through the normal path: its own branch and a PR.
    expect(task.status, task.error).toBe("done");
    expect(t.ghCalls()[0]!.args).toEqual(expect.arrayContaining(["--base", "main", "--head", task.branch]));
  });

  it("main guard: a task that moves main in the clone fails and pushes nothing", async () => {
    const { t, originBranches } = setup("move-main");
    const task = await t.runTask();
    expect(task.status).toBe("failed");
    expect(task.error).toMatch(/main moved in your clone/);
    expect(originBranches()).toEqual(["refs/heads/main"]);
    expect(t.ghCalls()).toEqual([]);
    expect(t.fx.sha(t.fx.origin, "refs/heads/main")).not.toBe("");
  });

  it("code tasks: git hooks the task edited run without the runner's secrets, and the push runs no hooks", async () => {
    const { t } = setup("hooks");
    // Like this repo: a relative hooks path, which resolves inside the task's worktree.
    t.fx.git(t.fx.clone, "config", "core.hooksPath", ".githooks");
    const task = await t.runTask();
    expect(task.status, task.error).toBe("done");
    const log = readFileSync(path.join(t.fx.root, "hooks.log"), "utf8").trim().split("\n");
    // The repo's commit hook still runs (never --no-verify), just without secrets.
    expect(log).toEqual(["pre-commit token= key="]);
  });

  it("code tasks: a core.fsmonitor the task wrote into git config never runs in the runner's git", async () => {
    const { t } = setup("fsmonitor");
    const task = await t.runTask();
    expect(task.status, task.error).toBe("done");
    expect(existsSync(path.join(t.fx.root, "fsmonitor-ran")), "the fsmonitor script ran").toBe(false);
  });

  it("code tasks: a test command that gets around the sandbox and pushes main fails the task loudly instead of ending done", async () => {
    // Env vars cannot stop this (the code can unset them); this checks that it is caught.
    const t = setupTasks({ testCommand: "env -u GIT_CONFIG_COUNT git push -q origin HEAD:refs/heads/main" });
    cleanup = t.fx.cleanup;
    const before = t.fx.sha(t.fx.origin, "refs/heads/main");
    const task = await t.runTask();
    expect(t.fx.sha(t.fx.origin, "refs/heads/main"), "the test command did not manage to push main").not.toBe(before);
    expect(task.status).toBe("failed");
    expect(task.error).toMatch(/main on GitHub moved while the task ran.*check it now/);
    expect(t.fx.sha(t.fx.origin, `refs/heads/${task.branch}`)).toBe("");
    expect(t.ghCalls()).toEqual([]);
  });

  it("main guard: the task gets no GitHub token, API key, ssh agent or gh login", async () => {
    const { t } = setup("edit");
    await t.runTask();
    const env = t.claudeCall()!.env;
    expect(env.GITHUB_TOKEN).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.SSH_AUTH_SOCK).toBeUndefined();
    expect(env.CLAUDECODE).toBeUndefined();
    expect(env.GH_CONFIG_DIR).toContain("empty-gh-config");
  });
});

describe("safety: commits and PRs are the owner's alone", () => {
  it("authorship: AI trailers in Claude's message, title and summary never reach the commit or the PR", async () => {
    const { t } = setup("attribution");
    const task = await t.runTask();
    expect(task.status, task.error).toBe("done");
    const message = t.fx.git(t.fx.origin, "log", "-1", "--format=%B", task.commitSha!);
    expect(message).toBe("feat: add CHANGE.md");
    const pr = t.ghCalls()[0]!;
    const title = pr.args[pr.args.indexOf("--title") + 1]!;
    const text = `${title}\n${pr.stdin}`;
    expect(text).not.toMatch(/co-authored-by|generated with|claude|anthropic|🤖/i);
    // The model's title had a robot emoji, so it was dropped for the instruction.
    expect(title).toBe("Add a CHANGE.md file");
    expect(pr.stdin.startsWith("Adds CHANGE.md.\n")).toBe(true);
  });

  it("authorship: a commit Claude made itself with a Co-Authored-By trailer is never pushed", async () => {
    const { t, originBranches, expectMainUntouched } = setup("trailer");
    const task = await t.runTask();
    expect(task.status).toBe("failed");
    expect(task.error).toMatch(/authorship rules.*Co-Authored-By/);
    expect(originBranches()).toEqual(["refs/heads/main"]);
    expect(t.ghCalls()).toEqual([]);
    expectMainUntouched();
  });

  it("code tasks: a commit added after the authorship check is never pushed", async () => {
    // The test command runs after the commits were checked, and can commit by itself.
    const t = setupTasks({
      testCommand:
        'git -c commit.gpgsign=false -c user.name=Someone -c user.email=someone@else.com commit -q --allow-empty -m "feat: later" -m "Co-Authored-By: Someone <someone@else.com>"',
    });
    cleanup = t.fx.cleanup;
    const task = await t.runTask();
    expect(task.status).toBe("failed");
    expect(t.fx.git(t.fx.origin, "for-each-ref", "--format=%(refname)", "refs/heads")).toBe("refs/heads/main");
    expect(t.ghCalls()).toEqual([]);
  });

  it("code tasks: a commit the tests add by the owner's own identity is never pushed unchecked", async () => {
    const t = setupTasks({ testCommand: 'git -c commit.gpgsign=false commit -q --allow-empty -m "feat: from the tests"' });
    cleanup = t.fx.cleanup;
    const task = await t.runTask();
    expect(task.status).toBe("failed");
    expect(task.error).toMatch(/changed after .*checked.*Nothing was pushed/);
    expect(t.fx.git(t.fx.origin, "for-each-ref", "--format=%(refname)", "refs/heads")).toBe("refs/heads/main");
    expect(t.ghCalls()).toEqual([]);
  });

  it("code tasks: a change to the repo's CLAUDE.md opens its PR, and the PR description counts that file without naming it", async () => {
    const { t } = setup("claude-md");
    const task = await t.runTask();
    expect(task.status, task.error).toBe("done");
    expect(task.changedFiles).toEqual(["CLAUDE.md"]);
    const body = t.ghCalls()[0]!.stdin ?? "";
    expect(body).not.toMatch(/claude/i);
    expect(body).toContain("1 more changed file, not named here (see the diff)");
  });

  it("code tasks: a changed file named like an AI trailer is refused before anything is pushed", async () => {
    const { t, originBranches } = setup("trailer-file");
    const task = await t.runTask();
    expect(task.status).toBe("failed");
    expect(task.error).toMatch(/authorship rules.*Generated with/);
    expect(originBranches()).toEqual(["refs/heads/main"]);
    expect(t.ghCalls()).toEqual([]);
  });

  it("authorship: a commit under someone else's identity is never pushed", async () => {
    const { t, originBranches } = setup("other-author");
    const task = await t.runTask();
    expect(task.status).toBe("failed");
    expect(task.error).toMatch(/someone@example\.com/);
    expect(originBranches()).toEqual(["refs/heads/main"]);
  });
});
