import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { claudeTaskArgs, createClaudeTaskRunner, parseReport, taskPrompt, type ClaudeTaskInput } from "./claude-runner.js";
import { FAKE_CLAUDE } from "./testing/fixture.js";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function input(overrides: Partial<ClaudeTaskInput> & { mode?: string } = {}): ClaudeTaskInput & { record: string } {
  const cwd = mkdtempSync(path.join(tmpdir(), "code-tasks-runner-"));
  dirs.push(cwd);
  const record = path.join(cwd, "..", `${path.basename(cwd)}.json`);
  dirs.push(record);
  const { mode = "edit", ...rest } = overrides;
  return {
    cwd,
    prompt: "Add a file",
    appendSystemPrompt: "",
    allowedBash: [],
    env: { ...process.env, FAKE_CLAUDE_MODE: mode, FAKE_CLAUDE_RECORD: record },
    maxBudgetUsd: 5,
    timeoutMs: 10_000,
    signal: new AbortController().signal,
    onStep: () => {},
    record,
    ...rest,
  };
}

const flag = (args: string[], name: string): string | undefined => args[args.indexOf(name) + 1];

describe("claude task runner", () => {
  it("claude args: none of Majed's settings, no MCP, no prompts, no saved session", () => {
    const args = claudeTaskArgs({ bin: "claude", model: undefined }, { appendSystemPrompt: "", allowedBash: [], maxBudgetUsd: 3 });
    expect(args.slice(0, 1)).toEqual(["-p"]);
    expect(flag(args, "--setting-sources")).toBe("");
    expect(args).toContain("--strict-mcp-config");
    expect(args).not.toContain("--mcp-config");
    expect(args).toContain("--disable-slash-commands");
    expect(args).toContain("--no-session-persistence");
    expect(flag(args, "--permission-prompts")).toBe("none");
    expect(flag(args, "--max-budget-usd")).toBe("3.00");
    expect(args).not.toContain("--dangerously-skip-permissions");
    expect(args.join(" ")).not.toMatch(/bypassPermissions/);
    expect(JSON.parse(flag(args, "--settings")!)).toEqual({ includeCoAuthoredBy: false, attribution: { commit: "", pr: "" } });
  });

  it("claude args: file tools and test commands only; push, commit, branch switching, gh and the web are denied", () => {
    const args = claudeTaskArgs(
      { bin: "claude", model: "opus" },
      { appendSystemPrompt: "rules", allowedBash: ["Bash(make check:*)", "Bash(git push:*)"], maxBudgetUsd: 1 },
    );
    expect(flag(args, "--tools")).toBe("Read,Edit,Write,Glob,Grep,Bash");
    const allowed = flag(args, "--allowedTools")!.split(",");
    expect(allowed).toContain("Bash(make check:*)");
    expect(allowed).not.toContain("Bash");
    const denied = flag(args, "--disallowedTools")!.split(",");
    for (const rule of ["Bash(git push:*)", "Bash(git commit:*)", "Bash(git checkout:*)", "Bash(git switch:*)", "Bash(gh:*)", "WebFetch", "WebSearch"]) {
      expect(denied, rule).toContain(rule);
    }
    expect(flag(args, "--append-system-prompt")).toBe("rules");
    expect(flag(args, "--model")).toBe("opus");
  });

  it("claude args: git log, diff and show cannot write a file with --output", () => {
    const args = claudeTaskArgs({ bin: "claude", model: undefined }, { appendSystemPrompt: "", allowedBash: [], maxBudgetUsd: 1 });
    const denied = flag(args, "--disallowedTools")!.split(",");
    for (const rule of ["Bash(git log *--output*)", "Bash(git diff *--output*)", "Bash(git show *--output*)"]) {
      expect(denied, rule).toContain(rule);
    }
  });

  it("claude runner: runs in the worktree, sends the prompt on stdin and reads the result", async () => {
    const steps: string[] = [];
    const i = input({ onStep: (s) => steps.push(s) });
    const result = await createClaudeTaskRunner({ bin: FAKE_CLAUDE, model: undefined }).run(i);
    expect(result).toMatchObject({ ok: true, costUsd: 0.42, numTurns: 3, subtype: "success" });
    expect(parseReport(result.answer)).toEqual({ commitMessage: "feat: add CHANGE.md", prTitle: "Add CHANGE.md", summary: "Adds CHANGE.md with a short note." });
    expect(steps).toEqual(["Write"]);
    const record = JSON.parse(readFileSync(i.record, "utf8"));
    expect(record.stdin).toBe("Add a file");
    expect(path.basename(record.cwd)).toBe(path.basename(i.cwd));
  });

  it("claude runner: an error result is a failure with Claude Code's reason", async () => {
    const result = await createClaudeTaskRunner({ bin: FAKE_CLAUDE, model: undefined }).run(input({ mode: "fail" }));
    expect(result).toMatchObject({ ok: false, subtype: "error_max_budget_usd" });
  });

  it("claude runner: a run that goes past the time limit is stopped", async () => {
    const result = await createClaudeTaskRunner({ bin: FAKE_CLAUDE, model: undefined }).run(input({ mode: "hang", timeoutMs: 300 }));
    expect(result).toMatchObject({ ok: false, subtype: "timeout" });
  });

  it("claude runner: stopping ends the run, even when the stop came first", async () => {
    const controller = new AbortController();
    const runner = createClaudeTaskRunner({ bin: FAKE_CLAUDE, model: undefined });
    const running = runner.run(input({ mode: "hang", signal: controller.signal }));
    setTimeout(() => controller.abort(), 200);
    expect(await running).toMatchObject({ ok: false, subtype: "stopped" });
    expect(await runner.run(input({ mode: "hang", signal: controller.signal }))).toMatchObject({ ok: false, subtype: "stopped" });
  });

  it("claude runner: a missing binary is a clear error", async () => {
    await expect(createClaudeTaskRunner({ bin: "/nonexistent/claude", model: undefined }).run(input())).rejects.toThrow(/Could not start Claude Code/);
  });

  it("task prompt: tells Claude not to commit, push or touch the base branch", () => {
    const prompt = taskPrompt({ instruction: "Fix it", branch: "assistant/fix-it-abc123", baseBranch: "main" });
    expect(prompt).toContain("<task>\nFix it\n</task>");
    expect(prompt).toMatch(/Do not commit, push, switch branches or touch main/);
  });

  it("report: takes the last json block and ignores anything that is not valid", () => {
    expect(parseReport("no block")).toEqual({});
    expect(parseReport("```json\n{not json}\n```")).toEqual({});
    expect(parseReport('```json\n{"commitMessage": 5}\n```')).toEqual({});
    expect(parseReport('```json\n{"prTitle":"a"}\n```\n```json\n{"prTitle":"b"}\n```')).toEqual({ prTitle: "b" });
  });
});
