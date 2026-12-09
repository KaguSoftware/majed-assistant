/**
 * Headless Claude Code (`claude -p`) inside a task's worktree.
 *
 * Same lockdown as the brain's adapter (apps/brain/src/claude-code.ts): none
 * of Majed's own settings, hooks, plugins, skills or MCP servers, nobody to
 * answer permission prompts so anything not allowed is denied, no session
 * saved. The difference is the job: this run works in a repo, so it gets the
 * file tools and a short list of Bash commands for tests, and it runs with
 * the worktree as its working directory instead of an empty folder.
 *
 * It cannot commit, push, switch branches or use gh: those are denied here,
 * and the environment it runs in has no credentials and blocks every push.
 */
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { z } from "zod";
import { killGroup } from "./exec.js";

export interface ClaudeTaskInput {
  cwd: string;
  prompt: string;
  /** The repo's own rules (its CLAUDE.md), added to Claude Code's default system prompt. */
  appendSystemPrompt: string;
  /** Extra Bash permission rules, e.g. "Bash(pnpm test:*)". */
  allowedBash: readonly string[];
  env: NodeJS.ProcessEnv;
  maxBudgetUsd: number;
  timeoutMs: number;
  signal: AbortSignal;
  /** A short label for the latest step, such as "Edit", for code_task_status. */
  onStep: (step: string) => void;
}

export interface ClaudeTaskResult {
  ok: boolean;
  /** Claude's final message, or why the run failed. */
  answer: string;
  costUsd: number;
  numTurns: number;
  /** Claude Code's result subtype, or "timeout", "stopped", "no_result". */
  subtype: string;
}

export interface ClaudeTaskRunner {
  run(input: ClaudeTaskInput): Promise<ClaudeTaskResult>;
}

export const FILE_TOOLS = ["Read", "Edit", "Write", "Glob", "Grep"] as const;

/** Bash commands a task may run unless the repo list adds more. Read-only git, and tests. */
export const DEFAULT_BASH = [
  "Bash(git status:*)",
  "Bash(git diff:*)",
  "Bash(git log:*)",
  "Bash(git show:*)",
  "Bash(ls:*)",
  "Bash(pnpm test:*)",
  "Bash(pnpm run test:*)",
  "Bash(pnpm typecheck:*)",
  "Bash(pnpm run typecheck:*)",
  "Bash(pnpm exec vitest:*)",
  "Bash(npm test:*)",
  "Bash(npm run test:*)",
  "Bash(npx vitest:*)",
] as const;

/** Denied even if a repo's list would allow them. */
export const DENIED = [
  "Bash(git push:*)",
  "Bash(git commit:*)",
  "Bash(git checkout:*)",
  "Bash(git switch:*)",
  "Bash(git branch:*)",
  "Bash(git reset:*)",
  "Bash(git rebase:*)",
  "Bash(git merge:*)",
  "Bash(git update-ref:*)",
  "Bash(git worktree:*)",
  "Bash(git remote:*)",
  "Bash(git config:*)",
  "Bash(git -c:*)",
  // --output writes any file, e.g. a core.fsmonitor into .git/config that the runner's git would run.
  "Bash(git log *--output*)",
  "Bash(git diff *--output*)",
  "Bash(git show *--output*)",
  "Bash(gh:*)",
  "Bash(curl:*)",
  "Bash(wget:*)",
  "WebFetch",
  "WebSearch",
] as const;

/** No co-author or "Generated with" lines, in case Claude ever does write a commit or PR text. */
const ATTRIBUTION_OFF = { includeCoAuthoredBy: false, attribution: { commit: "", pr: "" } };

export interface ClaudeTaskRunnerOptions {
  bin: string;
  model: string | undefined;
}

export function claudeTaskArgs(options: ClaudeTaskRunnerOptions, input: Pick<ClaudeTaskInput, "appendSystemPrompt" | "allowedBash" | "maxBudgetUsd">): string[] {
  const bash = [...new Set([...DEFAULT_BASH, ...input.allowedBash])];
  return [
    "-p",
    "--output-format", "stream-json",
    "--verbose",
    // No user, project or local settings: no hooks, plugins or extra permissions.
    "--setting-sources", "",
    "--settings", JSON.stringify(ATTRIBUTION_OFF),
    // No MCP servers at all.
    "--strict-mcp-config",
    "--disable-slash-commands",
    "--tools", [...FILE_TOOLS, "Bash"].join(","),
    "--allowedTools", [...FILE_TOOLS, ...bash].join(","),
    "--disallowedTools", DENIED.join(","),
    // Nobody is there to answer a permission prompt: anything not allowed above is denied.
    "--permission-prompts", "none",
    "--no-session-persistence",
    "--max-budget-usd", input.maxBudgetUsd.toFixed(2),
    ...(input.appendSystemPrompt ? ["--append-system-prompt", input.appendSystemPrompt] : []),
    ...(options.model ? ["--model", options.model] : []),
  ];
}

// Claude Code's stream-json output is validated like any other outside input.
const AssistantLine = z.object({
  type: z.literal("assistant"),
  message: z.object({
    content: z.array(z.looseObject({ type: z.string(), name: z.string().optional() })),
  }),
});

const ResultLine = z.object({
  type: z.literal("result"),
  subtype: z.string(),
  is_error: z.boolean(),
  result: z.string().optional(),
  total_cost_usd: z.number().nonnegative().optional(),
  num_turns: z.number().int().nonnegative().optional(),
});

export function createClaudeTaskRunner(options: ClaudeTaskRunnerOptions): ClaudeTaskRunner {
  return {
    run: (input) =>
      new Promise((resolve, reject) => {
        if (input.signal.aborted) {
          resolve({ ok: false, answer: "Stopped.", costUsd: 0, numTurns: 0, subtype: "stopped" });
          return;
        }
        const child = spawn(options.bin, claudeTaskArgs(options, input), {
          cwd: input.cwd,
          env: input.env,
          // Its own process group, so stopping it also stops the commands it started.
          detached: true,
          stdio: ["pipe", "pipe", "pipe"],
        });
        let result: z.infer<typeof ResultLine> | undefined;
        let stderr = "";
        let timedOut = false;
        const timer = setTimeout(() => {
          timedOut = true;
          killGroup(child.pid);
        }, input.timeoutMs);
        const onAbort = (): void => killGroup(child.pid);
        input.signal.addEventListener("abort", onAbort, { once: true });
        const cleanup = (): void => {
          clearTimeout(timer);
          input.signal.removeEventListener("abort", onAbort);
        };

        createInterface({ input: child.stdout }).on("line", (line) => {
          let json: unknown;
          try {
            json = JSON.parse(line);
          } catch {
            return;
          }
          const assistant = AssistantLine.safeParse(json);
          if (assistant.success) {
            for (const block of assistant.data.message.content) {
              if (block.type === "tool_use" && block.name) input.onStep(block.name.slice(0, 60));
            }
            return;
          }
          const parsed = ResultLine.safeParse(json);
          if (parsed.success) result = parsed.data;
        });
        child.stderr.on("data", (chunk: Buffer) => {
          stderr = (stderr + chunk.toString()).slice(-2000);
        });
        child.on("error", (error) => {
          cleanup();
          reject(new Error(`Could not start Claude Code (${options.bin}): ${error.message}`));
        });
        child.on("close", (code) => {
          cleanup();
          if (result) {
            const ok = !result.is_error && result.subtype === "success" && typeof result.result === "string";
            resolve({
              ok,
              answer: ok ? (result.result ?? "").trim() : `Claude Code could not finish the task (${result.subtype}).`,
              costUsd: result.total_cost_usd ?? 0,
              numTurns: result.num_turns ?? 0,
              subtype: result.subtype,
            });
            return;
          }
          const subtype = timedOut ? "timeout" : input.signal.aborted ? "stopped" : "no_result";
          const answer = timedOut
            ? `The task took longer than ${Math.round(input.timeoutMs / 60_000)} minutes and was stopped.`
            : input.signal.aborted
              ? "Stopped."
              : `Claude Code exited with code ${code} and no result. ${stderr.trim().split("\n").at(-1) ?? ""}`.trim();
          resolve({ ok: false, answer, costUsd: 0, numTurns: 0, subtype });
        });
        child.stdin.on("error", () => {});
        child.stdin.end(input.prompt);
      }),
  };
}

// ── What we ask for, and what we take back ──────────────────────────────────

export function taskPrompt(input: { instruction: string; branch: string; baseBranch: string }): string {
  return [
    `You are working on a coding task in a git worktree on branch ${input.branch}, which starts from ${input.baseBranch}.`,
    "",
    "<task>",
    input.instruction,
    "</task>",
    "",
    "Rules:",
    "- Make the change in this worktree and run the tests if you can.",
    `- Do not commit, push, switch branches or touch ${input.baseBranch}. The runner commits your changes and opens the pull request after you finish.`,
    "- No deploys, no database migrations, no secrets, no network calls.",
    "- When you are done, end your reply with exactly one JSON block like this:",
    "```json",
    '{"commitMessage": "fix: short conventional commit message", "prTitle": "Short pull request title", "summary": "Two or three sentences on what changed and why."}',
    "```",
    "- Write the commit message, title and summary as the repo owner would. Do not mention yourself, AI or any tool in them.",
  ].join("\n");
}

const ReportSchema = z.object({
  commitMessage: z.string().max(500).optional(),
  prTitle: z.string().max(300).optional(),
  summary: z.string().max(5_000).optional(),
});
export type TaskReport = z.infer<typeof ReportSchema>;

/** The last ```json block in Claude's answer, validated. Anything else gives an empty report. */
export function parseReport(answer: string): TaskReport {
  const blocks = [...answer.matchAll(/```json\s*([\s\S]*?)```/g)];
  const last = blocks.at(-1)?.[1];
  if (!last) return {};
  try {
    const parsed = ReportSchema.safeParse(JSON.parse(last));
    return parsed.success ? parsed.data : {};
  } catch {
    return {};
  }
}
