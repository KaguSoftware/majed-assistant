import { writeFileSync } from "node:fs";
import path from "node:path";
import { fakeHost, OWNER } from "@assistant/mcp-server/testing";
import { afterEach, describe, expect, it } from "vitest";
import type { ClaudeTaskRunner } from "./claude-runner.js";
import { createCodeTasks } from "./index.js";
import { setupTasks } from "./testing/fixture.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function waitingRunner() {
  const started: string[] = [];
  const runner: ClaudeTaskRunner = {
    run: (input) => {
      started.push(input.cwd);
      return new Promise((resolve) => {
        const stop = (): void => resolve({ ok: false, answer: "Stopped.", costUsd: 0, numTurns: 0, subtype: "stopped" });
        if (input.signal.aborted) stop();
        input.signal.addEventListener("abort", stop);
      });
    },
  };
  return { started, runner };
}

async function until(condition: () => boolean, timeoutMs = 5_000): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("task manager", () => {
  it("task manager: refuses a third task while two are running, and takes it once one stops", async () => {
    const { started, runner } = waitingRunner();
    const t = setupTasks({ runner });
    cleanups.push(t.fx.cleanup);
    const approve = async () => {
      const draft = await t.draftTask();
      return t.gateway.approve(draft.id, OWNER, draft.payloadHash);
    };
    const first = await approve();
    const second = await approve();
    expect([first.status, second.status]).toEqual(["executed", "executed"]);
    await until(() => started.length === 2);

    const third = await approve();
    expect(third.status).toBe("failed");
    expect(third.error).toMatch(/2 code tasks are already running/);
    expect(started).toHaveLength(2);

    await t.manager.stop((first.result as { taskId: string }).taskId);
    const fourth = await approve();
    expect(fourth.status).toBe("executed");
    await until(() => started.length === 3);
    await t.manager.stop((second.result as { taskId: string }).taskId);
    await t.manager.stop((fourth.result as { taskId: string }).taskId);
  });

  it("task manager: two approvals at the same moment cannot both take the last slot", async () => {
    const { runner } = waitingRunner();
    const t = setupTasks({ runner });
    cleanups.push(t.fx.cleanup);
    const drafts = await Promise.all([t.draftTask("one"), t.draftTask("two"), t.draftTask("three")]);
    const results = await Promise.all(drafts.map((d) => t.gateway.approve(d.id, OWNER, d.payloadHash)));
    expect(results.filter((r) => r.status === "executed")).toHaveLength(2);
    expect(results.filter((r) => r.status === "failed")).toHaveLength(1);
    for (const r of results.filter((r) => r.status === "executed")) await t.manager.stop((r.result as { taskId: string }).taskId);
  });

  it("task manager: a stopped task pushes nothing and keeps its worktree", async () => {
    const { started, runner } = waitingRunner();
    const t = setupTasks({ runner });
    cleanups.push(t.fx.cleanup);
    const draft = await t.draftTask();
    const approved = await t.gateway.approve(draft.id, OWNER, draft.payloadHash);
    const taskId = (approved.result as { taskId: string }).taskId;
    await until(() => started.length === 1);
    const task = await t.manager.stop(taskId);
    expect(task.status).toBe("stopped");
    expect(t.fx.git(t.fx.origin, "for-each-ref", "--format=%(refname)", "refs/heads")).toBe("refs/heads/main");
    expect(t.fx.git(t.fx.clone, "worktree", "list")).toContain(taskId);
    expect(t.ghCalls()).toEqual([]);
  });

  /** A task whose stop is approved just before the runner runs the given git subcommand. */
  function stopAt(subcommand: string, options: { testCommand?: string } = {}) {
    const holder: { t?: ReturnType<typeof setupTasks> } = {};
    let stopping: Promise<unknown> | undefined;
    const t = setupTasks({
      ...options,
      beforeExec: async (call) => {
        if (stopping || call[0] !== "git" || !call.includes(subcommand)) return;
        const [task] = await holder.t!.manager.list(1);
        stopping = holder.t!.manager.stop(task!.taskId).catch(() => undefined);
        await new Promise((r) => setTimeout(r, 20));
      },
    });
    holder.t = t;
    return t;
  }

  it("code tasks: a stop approved after Claude finished pushes nothing", async () => {
    const t = stopAt("commit");
    cleanups.push(t.fx.cleanup);
    const task = await t.runTask();
    expect(task.status).toBe("stopped");
    expect(task.error).toMatch(/Nothing was pushed/);
    expect(t.fx.git(t.fx.origin, "for-each-ref", "--format=%(refname)", "refs/heads")).toBe("refs/heads/main");
    expect(t.ghCalls()).toEqual([]);
  });

  it("code tasks: a stop approved during the push opens no PR and says the branch was pushed", async () => {
    const t = stopAt("push");
    cleanups.push(t.fx.cleanup);
    const task = await t.runTask();
    expect(task.status).toBe("stopped");
    expect(task.error).toMatch(/was pushed.*no pull request was opened/i);
    expect(t.ghCalls()).toEqual([]);
  });

  it("task manager: a task that changes nothing ends done with no push and no PR", async () => {
    const t = setupTasks({ mode: "noop" });
    cleanups.push(t.fx.cleanup);
    const task = await t.runTask();
    expect(task.status).toBe("done");
    expect(task.prUrl).toBeUndefined();
    expect(t.calls.some((c) => c.includes("push"))).toBe(false);
    expect(t.ghCalls()).toEqual([]);
  });

  it("task manager: when Claude Code fails, the task fails with its reason and pushes nothing", async () => {
    const t = setupTasks({ mode: "fail" });
    cleanups.push(t.fx.cleanup);
    const task = await t.runTask();
    expect(task.status).toBe("failed");
    expect(task.error).toMatch(/error_max_budget_usd/);
    expect(t.calls.some((c) => c.includes("push"))).toBe(false);
  });

  it("task manager: failing tests still open the PR, marked as failed", async () => {
    const t = setupTasks({ testCommand: "echo 1 failed; exit 1" });
    cleanups.push(t.fx.cleanup);
    const task = await t.runTask();
    expect(task.status).toBe("done");
    expect(task.testPassed).toBe(false);
    expect(t.ghCalls()[0]!.stdin).toContain("`echo 1 failed; exit 1`: failed");
  });

  it("task manager: when gh cannot open the PR, the task fails and says the branch was pushed", async () => {
    const t = setupTasks({ ghMode: "fail" });
    cleanups.push(t.fx.cleanup);
    const task = await t.runTask();
    expect(task.status).toBe("failed");
    expect(task.error).toMatch(/Pushed assistant\/.+, but could not open the pull request: GraphQL/);
  });

  it("task manager: a task that was running when the brain restarted shows as failed", async () => {
    const { started, runner } = waitingRunner();
    const t = setupTasks({ runner });
    cleanups.push(t.fx.cleanup);
    const draft = await t.draftTask();
    const approved = await t.gateway.approve(draft.id, OWNER, draft.payloadHash);
    const taskId = (approved.result as { taskId: string }).taskId;
    await until(() => started.length === 1);

    // A new manager reading the same task log, as after a restart.
    const { manager: restarted } = createCodeTasks(t.host, { runner });
    const task = await restarted.get(taskId);
    expect(task?.status).toBe("failed");
    expect(task?.error).toMatch(/restarted/);
    await t.manager.stop(taskId);
  });

  it("task manager: a damaged task log is ignored instead of crashing the tools", async () => {
    const t = setupTasks();
    cleanups.push(t.fx.cleanup);
    const dir = path.join(t.dataDir, "code-tasks");
    await import("node:fs/promises").then((fs) => fs.mkdir(dir, { recursive: true }));
    writeFileSync(path.join(dir, "tasks.json"), "{ not json");
    const { manager } = createCodeTasks(t.host);
    expect(await manager.list()).toEqual([]);
  });

  it("code_task_start: drafting for a repo that is not on the list is refused", async () => {
    const t = setupTasks();
    cleanups.push(t.fx.cleanup);
    await expect(t.draftTask("x", { repo: "nope" })).rejects.toThrow(/not in the code-task repo list \(demo\)/);
  });

  it("code_task_start: 'kaguos' and 'Kagu OS' find the kagu-os repo, since spaces, dashes and case are ignored (11 Dec)", async () => {
    const t = setupTasks();
    cleanups.push(t.fx.cleanup);
    const repo = (name: string) => ({ name, path: t.fx.clone, github: `majed/${name}`, baseBranch: "main" });
    writeFileSync(t.reposFile, JSON.stringify({ repos: [repo("kagu-os"), repo("kagu-website")] }));
    for (const said of ["kaguos", "Kagu OS", "KAGU-OS", "kagu_os"]) {
      const draft = await t.draftTask("Make it feel like an app", { repo: said });
      expect((draft.payload as { repo: string }).repo, said).toBe("kagu-os");
    }
    await expect(t.draftTask("x", { repo: "kagu" })).rejects.toThrow(/not in the code-task repo list/);
  });

  it("code_task_start: a name that loosely matches two repos is refused, naming both", async () => {
    const t = setupTasks();
    cleanups.push(t.fx.cleanup);
    const repo = (name: string) => ({ name, path: t.fx.clone, github: `majed/${name}`, baseBranch: "main" });
    writeFileSync(t.reposFile, JSON.stringify({ repos: [repo("kagu-os"), repo("kaguos")] }));
    await expect(t.draftTask("x", { repo: "Kagu OS" })).rejects.toThrow(/could be kagu-os or kaguos/);
  });

  it("code_task_status: an unknown task id is an error, not an empty list", async () => {
    const { pkg } = createCodeTasks(fakeHost());
    const status = pkg.tools.find((tool) => tool.name === "code_task_status")!;
    if (status.kind !== "read") throw new Error("expected a read tool");
    await expect(
      status.run({ taskId: "00000000-0000-4000-8000-000000000000" }, {} as never),
    ).rejects.toThrow(/no code task/);
  });
});
