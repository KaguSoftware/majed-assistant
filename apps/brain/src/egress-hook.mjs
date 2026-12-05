#!/usr/bin/env node
// A Claude Code PreToolUse hook for the assistant's Claude runs. Before Claude
// uses a built-in tool that sends text out (WebSearch, WebFetch), it asks the
// brain whether this turn may. Exit 0 lets the tool run; exit 2 blocks it and
// shows Claude the reason. Anything unexpected blocks: it fails closed.
const url = process.env.BRAIN_EGRESS_URL;
const token = process.env.BRAIN_RUN_TOKEN;

let raw = "";
for await (const chunk of process.stdin) raw += chunk;
let tool = "unknown";
try {
  tool = JSON.parse(raw).tool_name ?? tool;
} catch {
  // Keep "unknown"; the brain still decides.
}

function block(reason) {
  process.stderr.write(reason);
  process.exit(2);
}

if (!url || !token) block("Blocked: this run cannot check with the assistant whether it may use the web.");

try {
  const response = await fetch(url, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ tool }),
    signal: AbortSignal.timeout(5000),
  });
  const body = await response.json().catch(() => ({}));
  if (response.ok && body.allowed === true) process.exit(0);
  block(typeof body.reason === "string" ? body.reason : `Blocked: the assistant refused ${tool}.`);
} catch {
  block("Blocked: could not reach the assistant to check whether this run may use the web.");
}
