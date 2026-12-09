#!/usr/bin/env node
// A stand-in for the `claude` binary in tests. It records how it was called
// and prints stream-json lines in the shape real Claude Code 2.1 prints them.
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const mode = process.env.FAKE_CLAUDE_MODE ?? "success";
const stdin = readFileSync(0, "utf8");
const mcpConfigPath = args[args.indexOf("--mcp-config") + 1];

if (process.env.FAKE_CLAUDE_RECORD) {
  writeFileSync(
    process.env.FAKE_CLAUDE_RECORD,
    JSON.stringify({
      args,
      stdin,
      cwd: process.cwd(),
      cwdFiles: readdirSync(process.cwd()),
      mcpConfig: JSON.parse(readFileSync(mcpConfigPath, "utf8")),
      mcpConfigMode: (statSync(mcpConfigPath).mode & 0o777).toString(8),
      sawNestedEnv: "CLAUDECODE" in process.env,
      egressUrl: process.env.BRAIN_EGRESS_URL,
      runToken: process.env.BRAIN_RUN_TOKEN,
    }),
  );
}

const print = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);
const assistant = (content) =>
  print({ type: "assistant", message: { role: "assistant", content }, parent_tool_use_id: null, session_id: "s1" });

print({ type: "system", subtype: "init", cwd: process.cwd(), session_id: "s1", tools: [], mcp_servers: [] });

if (mode === "hang") {
  setInterval(() => {}, 1000);
} else if (mode === "hang-ignore-term") {
  process.on("SIGTERM", () => {});
  setInterval(() => {}, 1000);
} else if (mode === "crash") {
  process.stderr.write("Error: not logged in\n");
  process.exit(1);
} else if (mode === "budget") {
  print({ type: "result", subtype: "error_max_budget_usd", is_error: true, total_cost_usd: 0.5, num_turns: 3 });
} else {
  assistant([{ type: "text", text: "Let me check." }]);
  assistant([{ type: "tool_use", id: "tu0", name: "WebSearch", input: { query: "x" } }]);
  assistant([{ type: "tool_use", id: "tu1", name: "mcp__assistant__dummy_list_notes", input: {} }]);
  print({ type: "rate_limit_event", rate_limit_info: {} });
  process.stdout.write("this line is not json\n");
  assistant([{ type: "text", text: "You have no notes." }]);
  print({
    type: "result",
    subtype: "success",
    is_error: false,
    result: "You have no notes.\n",
    total_cost_usd: 0.0123,
    num_turns: 2,
    duration_ms: 4200,
    permission_denials: [],
  });
}
