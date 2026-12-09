/**
 * Claude, through Claude Code in headless mode (`claude -p`) on Majed's own
 * subscription.
 *
 * The run is locked down: it gets the assistant's MCP server and nothing
 * else. No settings, plugins, skills or MCP servers from Majed's own Claude
 * Code setup are loaded, so the only tools it has are the ones behind the
 * approval gate (plus the built-ins named in CLAUDE_BUILTIN_TOOLS).
 */
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { MCP_SERVER_NAME } from "@assistant/mcp-server";
import { z } from "zod";

export interface ClaudeRunInput {
  prompt: string;
  systemPrompt: string;
  /** The brain's MCP endpoint and the one-run token for it. */
  mcp: { url: string; token: string };
  /** The most this run may cost, as counted by Claude Code. */
  maxBudgetUsd: number;
  signal: AbortSignal;
  onDelta: (text: string) => void;
  /**
   * Called when Claude uses a built-in Claude Code tool such as WebSearch.
   * Those tools do not go through the gateway, so their results are never
   * wrapped; the brain marks the turn as having read outside text instead.
   */
  onBuiltinTool: (name: string) => void;
}

export interface ClaudeRunResult {
  ok: boolean;
  answer: string;
  /** Cost as reported by Claude Code. On a subscription this is an estimate, not a bill. */
  costUsd: number;
  numTurns: number;
  /** Claude Code's own result subtype, e.g. "success" or "error_max_budget_usd". */
  subtype: string;
}

export interface ClaudeCode {
  run(input: ClaudeRunInput): Promise<ClaudeRunResult>;
}

export interface ClaudeCodeOptions {
  bin: string;
  model: string | undefined;
  /** Built-in Claude Code tools to allow. Empty means MCP tools only. */
  builtinTools: string[];
  timeoutMs: number;
  /** How long a stopped run gets after SIGTERM before it is killed. Default 5 s. */
  killGraceMs?: number;
}

// Claude Code's stream-json output is validated like any other outside input.
const AssistantLine = z.object({
  type: z.literal("assistant"),
  message: z.object({
    content: z.array(z.looseObject({ type: z.string(), text: z.string().optional(), name: z.string().optional() })),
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

export function claudeArgs(options: ClaudeCodeOptions, input: { systemPrompt: string; mcpConfigPath: string; maxBudgetUsd: number }): string[] {
  return [
    "-p",
    "--output-format", "stream-json",
    "--verbose",
    "--system-prompt", input.systemPrompt,
    "--mcp-config", input.mcpConfigPath,
    // Only the assistant's MCP server; none of the ones Majed's own sessions use.
    "--strict-mcp-config",
    // No user, project or local settings: no hooks, plugins or extra permissions.
    "--setting-sources", "",
    "--disable-slash-commands",
    "--tools", options.builtinTools.join(","),
    "--allowedTools", [`mcp__${MCP_SERVER_NAME}`, ...options.builtinTools].join(","),
    // Nobody is there to answer a permission prompt: anything not allowed above is denied.
    "--permission-prompts", "none",
    "--no-session-persistence",
    "--max-budget-usd", input.maxBudgetUsd.toFixed(2),
    // Built-in tools send text out, so each use is checked with the brain first (egress-hook.mjs).
    ...(options.builtinTools.length > 0 ? ["--settings", JSON.stringify(egressHookSettings(options.builtinTools))] : []),
    ...(options.model ? ["--model", options.model] : []),
  ];
}

export const EGRESS_HOOK = fileURLToPath(new URL("./egress-hook.mjs", import.meta.url));

/** Claude Code settings with a PreToolUse hook that asks the brain before any built-in tool runs. */
export function egressHookSettings(builtinTools: string[]): Record<string, unknown> {
  const quote = (s: string): string => `'${s.replaceAll("'", `'\\''`)}'`;
  return {
    hooks: {
      PreToolUse: [
        {
          matcher: builtinTools.join("|"),
          hooks: [{ type: "command", command: `${quote(process.execPath)} ${quote(EGRESS_HOOK)}`, timeout: 10 }],
        },
      ],
    },
  };
}

export function createClaudeCode(options: ClaudeCodeOptions): ClaudeCode {
  return {
    async run(input) {
      // An empty folder: no CLAUDE.md and no repo for Claude Code to pick up.
      const dir = await mkdtemp(path.join(tmpdir(), "assistant-claude-"));
      try {
        const mcpConfigPath = path.join(dir, "mcp.json");
        await writeFile(
          mcpConfigPath,
          JSON.stringify({
            mcpServers: {
              [MCP_SERVER_NAME]: {
                type: "http",
                url: input.mcp.url,
                headers: { Authorization: `Bearer ${input.mcp.token}` },
              },
            },
          }),
          { mode: 0o600 },
        );
        return await runProcess(options, input, dir, mcpConfigPath);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  };
}

function runProcess(
  options: ClaudeCodeOptions,
  input: ClaudeRunInput,
  cwd: string,
  mcpConfigPath: string,
): Promise<ClaudeRunResult> {
  return new Promise((resolve, reject) => {
    // When the brain itself was started from a Claude Code session, do not look like a nested one.
    const { CLAUDECODE: _a, CLAUDE_CODE_ENTRYPOINT: _b, ...inherited } = process.env;
    // What egress-hook.mjs needs to ask the brain. The token only works for this run.
    const env = {
      ...inherited,
      BRAIN_EGRESS_URL: new URL("/egress", input.mcp.url).toString(),
      BRAIN_RUN_TOKEN: input.mcp.token,
    };
    const child = spawn(options.bin, claudeArgs(options, { ...input, mcpConfigPath }), {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      // Its own process group, so stopping it also stops anything it started that still holds its output.
      detached: true,
    });

    let result: z.infer<typeof ResultLine> | undefined;
    let stderr = "";
    let timedOut = false;
    let killTimer: NodeJS.Timeout | undefined;
    const signalGroup = (signal: NodeJS.Signals): void => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, signal);
      } catch {
        child.kill(signal);
      }
    };
    // SIGTERM first; a run that ignores it is killed, so a hung run can never hang the turn.
    const stop = (): void => {
      if (killTimer) return;
      signalGroup("SIGTERM");
      killTimer = setTimeout(() => signalGroup("SIGKILL"), options.killGraceMs ?? 5_000);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, options.timeoutMs);
    const onAbort = (): void => stop();
    input.signal.addEventListener("abort", onAbort, { once: true });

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
          if (block.type === "text" && block.text) input.onDelta(block.text);
          // Claude Code prints the tool_use before it runs the tool, so this arrives before any later draft.
          if (block.type === "tool_use" && block.name && !block.name.startsWith("mcp__")) input.onBuiltinTool(block.name);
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
      clearTimeout(timer);
      clearTimeout(killTimer);
      input.signal.removeEventListener("abort", onAbort);
      reject(new Error(`Could not start Claude Code (${options.bin}): ${error.message}`));
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      input.signal.removeEventListener("abort", onAbort);
      if (result) {
        const ok = !result.is_error && result.subtype === "success" && typeof result.result === "string";
        resolve({
          ok,
          answer: ok ? (result.result ?? "").trim() : describeFailure(result.subtype),
          costUsd: result.total_cost_usd ?? 0,
          numTurns: result.num_turns ?? 0,
          subtype: result.subtype,
        });
        return;
      }
      const why = timedOut
        ? `Claude took longer than ${Math.round(options.timeoutMs / 1000)} seconds and was stopped.`
        : input.signal.aborted
          ? "Stopped."
          : `Claude Code exited with code ${code} and no result. ${stderr.trim().split("\n").at(-1) ?? ""}`.trim();
      resolve({ ok: false, answer: why, costUsd: 0, numTurns: 0, subtype: timedOut ? "timeout" : "no_result" });
    });

    child.stdin.on("error", () => {});
    child.stdin.end(input.prompt);
  });
}

function describeFailure(subtype: string): string {
  if (subtype === "error_max_budget_usd") return "Claude stopped: this request used up what is left of today's Claude limit.";
  if (subtype === "error_max_turns") return "Claude stopped: it reached the step limit before finishing.";
  return `Claude could not finish this request (${subtype}).`;
}

/** The prompt for one turn: the conversation so far, then the new message, labelled with who wrote it. */
export function claudePrompt(
  history: Array<{ request: string; answer: string }>,
  message: string,
  role: "owner" | "admin" = "owner",
): string {
  const speaker = role === "owner" ? "Majed" : "Admin";
  if (history.length === 0) {
    return role === "owner" ? message : `Message from another Kagu OS admin, not Majed:\n${message}`;
  }
  const earlier = history.map((t) => `${speaker}: ${t.request}\n\nAssistant: ${t.answer}`).join("\n\n");
  const label = role === "owner" ? "Majed's new message:" : "New message from another Kagu OS admin, not Majed:";
  return `<conversation_so_far>\n${earlier}\n</conversation_so_far>\n\n${label}\n${message}`;
}
