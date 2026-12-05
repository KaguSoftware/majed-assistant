import { OWNER, describeToolContract } from "@assistant/mcp-server/testing";
import { afterAll } from "vitest";
import type { ClaudeTaskRunner } from "./claude-runner.js";
import { createCodeTasksPackage } from "./index.js";
import { setupTasks } from "./testing/fixture.js";

// A real repo fixture and one running task (with a runner that waits to be
// stopped), so code_task_result and code_task_stop have a task to look at.
const waiting: ClaudeTaskRunner = {
  run: (input) =>
    new Promise((resolve) =>
      input.signal.addEventListener("abort", () => resolve({ ok: false, answer: "Stopped.", costUsd: 0, numTurns: 0, subtype: "stopped" })),
    ),
};
const t = setupTasks({ runner: waiting });
const draft = await t.draftTask();
const approved = await t.gateway.approve(draft.id, OWNER, draft.payloadHash);
const taskId = (approved.result as { taskId: string }).taskId;

afterAll(async () => {
  await t.manager.stop(taskId).catch(() => undefined);
  t.fx.cleanup();
});

// Every tool in this package needs a sample input here.
describeToolContract(() => createCodeTasksPackage(t.host, { manager: t.manager }), {
  samples: {
    code_task_start: { repo: "demo", instruction: "Add a CHANGE.md file" },
    code_task_status: {},
    code_task_result: { taskId },
    code_task_stop: { taskId },
  },
});
