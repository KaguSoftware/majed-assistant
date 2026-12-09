import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { claudeArgs, claudePrompt, createClaudeCode, type ClaudeRunInput } from "./claude-code.js";

const FAKE_CLAUDE = fileURLToPath(new URL("./testing/fake-claude.mjs", import.meta.url));

let scratch: string;
let recordPath: string;

beforeEach(async () => {
  scratch = await mkdtemp(path.join(tmpdir(), "claude-code-test-"));
  recordPath = path.join(scratch, "record.json");
  process.env["FAKE_CLAUDE_RECORD"] = recordPath;
  process.env["CLAUDECODE"] = "1";
});

afterEach(async () => {
  delete process.env["FAKE_CLAUDE_RECORD"];
  delete process.env["FAKE_CLAUDE_MODE"];
  delete process.env["CLAUDECODE"];
  await rm(scratch, { recursive: true, force: true });
});

function input(overrides: Partial<ClaudeRunInput> = {}): ClaudeRunInput & { deltas: string[] } {
  const deltas: string[] = [];
  return {
    prompt: "what are my notes?",
    systemPrompt: "SYSTEM PROMPT",
    mcp: { url: "http://127.0.0.1:8788/mcp", token: "run-token-123" },
    maxBudgetUsd: 1.5,
    signal: new AbortController().signal,
    onDelta: (t) => deltas.push(t),
    onBuiltinTool: () => {},
    deltas,
    ...overrides,
  };
}

const claude = (overrides: { builtinTools?: string[]; timeoutMs?: number; killGraceMs?: number; model?: string; bin?: string } = {}) =>
  createClaudeCode({ bin: FAKE_CLAUDE, model: undefined, builtinTools: ["WebSearch"], timeoutMs: 10_000, ...overrides });

const record = async () => JSON.parse(await readFile(recordPath, "utf8"));

describe("claude code adapter", () => {
  it("claude code: returns the answer, cost and turn count from the result line", async () => {
    const run = input();
    const result = await claude().run(run);
    expect(result).toEqual({ ok: true, answer: "You have no notes.", costUsd: 0.0123, numTurns: 2, subtype: "success" });
    expect(run.deltas).toEqual(["Let me check.", "You have no notes."]);
  });

  it("claude code: reports each built-in tool Claude uses, but not its MCP tools", async () => {
    const used: string[] = [];
    await claude().run(input({ onBuiltinTool: (name) => used.push(name) }));
    expect(used).toEqual(["WebSearch"]);
  });

  it("claude code: sends the prompt on stdin, not on the command line", async () => {
    await claude().run(input({ prompt: "private question about Parsa" }));
    const rec = await record();
    expect(rec.stdin).toBe("private question about Parsa");
    expect(rec.args.join(" ")).not.toContain("private question");
  });

  it("claude code: runs locked down to the assistant's MCP server", async () => {
    await claude().run(input());
    const { args } = await record();
    const value = (flag: string) => args[args.indexOf(flag) + 1];
    expect(args[0]).toBe("-p");
    expect(args).toContain("--strict-mcp-config");
    expect(args).toContain("--no-session-persistence");
    expect(args).toContain("--disable-slash-commands");
    expect(value("--setting-sources")).toBe("");
    expect(value("--permission-prompts")).toBe("none");
    expect(value("--tools")).toBe("WebSearch");
    expect(value("--allowedTools")).toBe("mcp__assistant,WebSearch");
    expect(value("--system-prompt")).toBe("SYSTEM PROMPT");
    expect(value("--max-budget-usd")).toBe("1.50");
    expect(value("--output-format")).toBe("stream-json");
    expect(args).not.toContain("--dangerously-skip-permissions");
    expect(args.join(" ")).not.toContain("bypassPermissions");
  });

  it("claude code: with no built-in tools allowed, it gets MCP tools only and no hook", () => {
    const args = claudeArgs(
      { bin: "claude", model: "opus", builtinTools: [], timeoutMs: 1 },
      { systemPrompt: "s", mcpConfigPath: "/x/mcp.json", maxBudgetUsd: 2 },
    );
    expect(args[args.indexOf("--tools") + 1]).toBe("");
    expect(args[args.indexOf("--allowedTools") + 1]).toBe("mcp__assistant");
    expect(args).not.toContain("--settings");
    expect(args.slice(-2)).toEqual(["--model", "opus"]);
  });

  it("claude code: every built-in tool is checked with the brain by the egress hook first", () => {
    const args = claudeArgs(
      { bin: "claude", model: undefined, builtinTools: ["WebSearch", "WebFetch"], timeoutMs: 1 },
      { systemPrompt: "s", mcpConfigPath: "/x/mcp.json", maxBudgetUsd: 2 },
    );
    const settings = JSON.parse(args[args.indexOf("--settings") + 1] ?? "{}");
    const hook = settings.hooks.PreToolUse[0];
    expect(hook.matcher).toBe("WebSearch|WebFetch");
    expect(hook.hooks[0].type).toBe("command");
    expect(hook.hooks[0].command).toContain("egress-hook.mjs");
  });

  it("claude code: gives the hook the brain's egress address and this run's token", async () => {
    await claude().run(input());
    const rec = await record();
    expect(rec.egressUrl).toBe("http://127.0.0.1:8788/egress");
    expect(rec.runToken).toBe("run-token-123");
  });

  it("claude code: gives the MCP token in a private file inside an empty folder, then deletes it", async () => {
    await claude().run(input());
    const rec = await record();
    expect(rec.mcpConfig).toEqual({
      mcpServers: {
        assistant: { type: "http", url: "http://127.0.0.1:8788/mcp", headers: { Authorization: "Bearer run-token-123" } },
      },
    });
    expect(rec.mcpConfigMode).toBe("600");
    expect(rec.cwdFiles).toEqual(["mcp.json"]);
    expect(rec.args.join(" ")).not.toContain("run-token-123");
    expect(existsSync(rec.cwd)).toBe(false);
  });

  it("claude code: does not pass on the nested-session marker from its own environment", async () => {
    await claude().run(input());
    expect((await record()).sawNestedEnv).toBe(false);
  });

  it("claude code: a run stopped by the budget is reported as not ok, with its cost", async () => {
    process.env["FAKE_CLAUDE_MODE"] = "budget";
    const result = await claude().run(input());
    expect(result).toEqual({
      ok: false,
      answer: "Claude stopped: this request used up what is left of today's Claude limit.",
      costUsd: 0.5,
      numTurns: 3,
      subtype: "error_max_budget_usd",
    });
  });

  it("claude code: a crash with no result line is reported with the last error line", async () => {
    process.env["FAKE_CLAUDE_MODE"] = "crash";
    const result = await claude().run(input());
    expect(result).toMatchObject({ ok: false, subtype: "no_result", costUsd: 0 });
    expect(result.answer).toBe("Claude Code exited with code 1 and no result. Error: not logged in");
  });

  it("claude code: a run that hangs is stopped at the time limit", async () => {
    process.env["FAKE_CLAUDE_MODE"] = "hang";
    const result = await claude({ timeoutMs: 300 }).run(input());
    expect(result).toMatchObject({ ok: false, subtype: "timeout" });
    expect(result.answer).toContain("was stopped");
  });

  it("claude code: aborting the turn stops the run", async () => {
    process.env["FAKE_CLAUDE_MODE"] = "hang";
    const abort = new AbortController();
    const pending = claude().run(input({ signal: abort.signal }));
    setTimeout(() => abort.abort(), 200);
    expect(await pending).toMatchObject({ ok: false, answer: "Stopped." });
  });

  it("claude code: a run that ignores SIGTERM is killed after the grace period instead of hanging the turn", async () => {
    process.env["FAKE_CLAUDE_MODE"] = "hang-ignore-term";
    const started = Date.now();
    const result = await claude({ timeoutMs: 300, killGraceMs: 300 }).run(input());
    expect(result).toMatchObject({ ok: false, subtype: "timeout" });
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it("claude code: a missing binary is a clear error", async () => {
    await expect(claude({ bin: "/nonexistent/claude" }).run(input())).rejects.toThrow(
      "Could not start Claude Code (/nonexistent/claude)",
    );
  });

  it("claude prompt: includes the conversation so far before the new message", () => {
    expect(claudePrompt([], "hello")).toBe("hello");
    expect(claudePrompt([{ request: "q1", answer: "a1" }], "q2")).toBe(
      "<conversation_so_far>\nMajed: q1\n\nAssistant: a1\n</conversation_so_far>\n\nMajed's new message:\nq2",
    );
    expect(claudePrompt([{ request: "q1", answer: "a1" }], "q2", "admin")).toBe(
      "<conversation_so_far>\nAdmin: q1\n\nAssistant: a1\n</conversation_so_far>\n\nNew message from another Kagu OS admin, not Majed:\nq2",
    );
  });
});
