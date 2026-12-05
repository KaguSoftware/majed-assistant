/**
 * The lane's "done when": a test task opens a PR and never touches main.
 * Real git (a bare origin and a clone), fake `claude` and fake `gh`.
 */
import { afterEach, describe, expect, it } from "vitest";
import { OWNER_EMAIL, setupTasks } from "./testing/fixture.js";

let cleanup: (() => void) | undefined;
afterEach(() => cleanup?.());

describe("code task end to end", () => {
  it("code task: an approved test task opens a PR from its own branch into main and never touches main", async () => {
    const t = setupTasks({ testCommand: "test -f CHANGE.md && echo all tests passed" });
    cleanup = t.fx.cleanup;
    const originMain = t.fx.sha(t.fx.origin, "refs/heads/main");
    const cloneMain = t.fx.sha(t.fx.clone, "refs/heads/main");

    const task = await t.runTask("Add a CHANGE.md file");

    expect(task.status, task.error).toBe("done");
    expect(task.prUrl).toBe("https://github.com/majed/demo/pull/7");
    expect(task.branch).toMatch(/^assistant\/add-a-change-md-file-[0-9a-f]{6}$/);
    expect(task.changedFiles).toEqual(["CHANGE.md"]);
    expect(task.testPassed).toBe(true);
    expect(task.testOutput).toContain("all tests passed");
    expect(task.summary).toBe("Adds CHANGE.md with a short note.");

    // The PR: from the task branch into main, through gh, never merged.
    const gh = t.ghCalls();
    expect(gh).toHaveLength(1);
    expect(gh[0]!.args.slice(0, 2)).toEqual(["pr", "create"]);
    expect(gh[0]!.args).toEqual(expect.arrayContaining(["--repo", "majed/demo", "--base", "main", "--head", task.branch]));
    expect(gh[0]!.stdin).toContain("Adds CHANGE.md with a short note.");
    expect(gh[0]!.stdin).toContain("`test -f CHANGE.md && echo all tests passed`: passed");
    expect(gh.some((c) => c.args.includes("merge"))).toBe(false);

    // The branch is on origin with one commit by the owner and a clean message.
    const pushed = t.fx.sha(t.fx.origin, `refs/heads/${task.branch}`);
    expect(pushed).toBe(task.commitSha);
    expect(t.fx.git(t.fx.origin, "log", "-1", "--format=%ae|%ce|%B", pushed)).toBe(`${OWNER_EMAIL}|${OWNER_EMAIL}|feat: add CHANGE.md`);
    expect(t.fx.git(t.fx.origin, "rev-list", "--count", `${originMain}..${pushed}`)).toBe("1");

    // Main is untouched everywhere, and Majed's working copy is still on main and clean.
    expect(t.fx.sha(t.fx.origin, "refs/heads/main")).toBe(originMain);
    expect(t.fx.sha(t.fx.clone, "refs/heads/main")).toBe(cloneMain);
    expect(t.fx.git(t.fx.clone, "symbolic-ref", "HEAD")).toBe("refs/heads/main");
    expect(t.fx.git(t.fx.clone, "status", "--porcelain")).toBe("");

    // Claude ran in the task's own worktree, not in the clone, and the worktree is gone after the PR.
    expect(t.claudeCall()!.cwd).toContain(`${task.taskId}`);
    expect(t.fx.git(t.fx.clone, "worktree", "list")).not.toContain(task.taskId);

    // The read tools report it back.
    const result = await t.gateway.call("code_task_result", { taskId: task.taskId }, { ...ctx() });
    expect(result).toMatchObject({ ok: true, output: { status: "done", prUrl: task.prUrl, testPassed: true } });
    const status = await t.gateway.call("code_task_status", {}, ctx());
    expect(status).toMatchObject({ ok: true, output: { running: 0, limit: 2, tasks: [{ taskId: task.taskId, status: "done" }] } });
  });
});

function ctx() {
  return {
    caller: { userId: "owner-user", role: "owner" as const },
    conversationId: "c1",
    turnId: "turn-read",
    model: "qwen" as const,
    signal: new AbortController().signal,
  };
}
