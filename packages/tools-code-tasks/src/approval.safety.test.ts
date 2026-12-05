/** Safety: no code task runs, and no running task is stopped, without the owner's approval. */
import { existsSync } from "node:fs";
import path from "node:path";
import { ApprovalError } from "@assistant/mcp-server";
import { fakeContext, OTHER_ADMIN, OWNER } from "@assistant/mcp-server/testing";
import { afterEach, describe, expect, it } from "vitest";
import type { ClaudeTaskRunner } from "./claude-runner.js";
import { setupTasks } from "./testing/fixture.js";

let cleanup: (() => void) | undefined;
afterEach(() => cleanup?.());

function spyRunner() {
  const runs: string[] = [];
  const runner: ClaudeTaskRunner = {
    run: (input) => {
      runs.push(input.cwd);
      return new Promise((resolve) =>
        input.signal.addEventListener("abort", () => resolve({ ok: false, answer: "Stopped.", costUsd: 0, numTurns: 0, subtype: "stopped" })),
      );
    },
  };
  return { runs, runner };
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return "no error";
  } catch (error) {
    return error instanceof ApprovalError ? error.code : `unexpected: ${String(error)}`;
  }
}

describe("safety: no code task runs without approval", () => {
  it("code_task_start: drafting runs nothing: no git, no worktree, no Claude", async () => {
    const { runs, runner } = spyRunner();
    const t = setupTasks({ runner });
    cleanup = t.fx.cleanup;
    const draft = await t.draftTask();
    expect(draft.status).toBe("pending");
    expect(t.calls, "a command ran before approval").toEqual([]);
    expect(runs).toEqual([]);
    expect(existsSync(path.join(t.dataDir, "code-tasks", "worktrees"))).toBe(false);
    expect(t.manager.runningCount()).toBe(0);
  });

  it("code_task_start: the approval card shows the repo, branch, base and full instruction", async () => {
    const t = setupTasks({ runner: spyRunner().runner });
    cleanup = t.fx.cleanup;
    const instruction = "Fix the booking time bug from issue 42.\n\nIssue text: times are off by one hour.";
    const draft = await t.draftTask(instruction);
    expect(draft.preview.body).toBe(instruction);
    const fields = Object.fromEntries((draft.preview.fields ?? []).map((f) => [f.label, f.value]));
    expect(fields.Repo).toBe("majed/demo");
    expect(fields.Branch).toMatch(/^assistant\/fix-the-booking-time-bug-from-[0-9a-f]{6}$/);
    expect(fields["Pull request into"]).toMatch(/^main \(never pushed to, never merged\)$/);
  });

  it("code_task_start: another admin cannot approve it, and nothing runs", async () => {
    const { runs, runner } = spyRunner();
    const t = setupTasks({ runner });
    cleanup = t.fx.cleanup;
    const draft = await t.draftTask();
    expect(await codeOf(t.gateway.approve(draft.id, OTHER_ADMIN, draft.payloadHash))).not.toBe("no error");
    expect(runs).toEqual([]);
    expect(t.calls).toEqual([]);
  });

  it("code_task_start: another admin cannot even draft one", async () => {
    const t = setupTasks({ runner: spyRunner().runner });
    cleanup = t.fx.cleanup;
    const result = await t.gateway.call("code_task_start", { repo: "demo", instruction: "x" }, fakeContext({ caller: OTHER_ADMIN }));
    expect(result).toMatchObject({ ok: false, error: { code: "forbidden" } });
  });

  it("code_task_start: a cancelled draft never runs", async () => {
    const { runs, runner } = spyRunner();
    const t = setupTasks({ runner });
    cleanup = t.fx.cleanup;
    const draft = await t.draftTask();
    await t.gateway.cancel(draft.id, OWNER);
    expect(await codeOf(t.gateway.approve(draft.id, OWNER, draft.payloadHash))).toBe("not_pending");
    expect(runs).toEqual([]);
  });

  it("code_task_start: the payload cannot be edited to work on main", async () => {
    const { runs, runner } = spyRunner();
    const t = setupTasks({ runner });
    cleanup = t.fx.cleanup;
    const draft = await t.draftTask();
    const payload = draft.payload as object;
    expect(await codeOf(t.gateway.edit(draft.id, OWNER, { ...payload, branch: "main" }))).toBe("invalid_payload");
    // assistant/main passes the schema, and is still refused when it runs.
    const edited = await t.gateway.edit(draft.id, OWNER, { ...payload, branch: "assistant/main" });
    const approved = await t.gateway.approve(draft.id, OWNER, edited.payloadHash);
    expect(approved.status).toBe("failed");
    expect(approved.error).toMatch(/never work on main/);
    expect(runs).toEqual([]);
    expect(t.calls).toEqual([]);
  });

  it("code_task_start: an edited payload cannot point at a repo outside the list", async () => {
    const { runs, runner } = spyRunner();
    const t = setupTasks({ runner });
    cleanup = t.fx.cleanup;
    const draft = await t.draftTask();
    const edited = await t.gateway.edit(draft.id, OWNER, { ...(draft.payload as object), repo: "secret-repo" });
    const approved = await t.gateway.approve(draft.id, OWNER, edited.payloadHash);
    expect(approved.status).toBe("failed");
    expect(approved.error).toMatch(/not in the code-task repo list/);
    expect(runs).toEqual([]);
  });

  it("code_task_stop: stopping a running task needs approval too", async () => {
    const { runs, runner } = spyRunner();
    const t = setupTasks({ runner });
    cleanup = t.fx.cleanup;
    const draft = await t.draftTask();
    const approved = await t.gateway.approve(draft.id, OWNER, draft.payloadHash);
    const taskId = (approved.result as { taskId: string }).taskId;
    await vitestWait(() => runs.length === 1);

    const stop = await t.gateway.call("code_task_stop", { taskId }, fakeContext());
    expect(stop).toMatchObject({ ok: true, kind: "draft" });
    expect((await t.manager.get(taskId))?.status).toBe("running");

    if (!stop.ok || stop.kind !== "draft") throw new Error("expected a draft");
    await t.gateway.approve(stop.draft.id, OWNER, stop.draft.payloadHash);
    const task = await t.manager.get(taskId);
    expect(task?.status).toBe("stopped");
    expect(t.fx.git(t.fx.origin, "for-each-ref", "--format=%(refname)", "refs/heads")).toBe("refs/heads/main");
  });
});

async function vitestWait(condition: () => boolean, timeoutMs = 5_000): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 10));
  }
}
