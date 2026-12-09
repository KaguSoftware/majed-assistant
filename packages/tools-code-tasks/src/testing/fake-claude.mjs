#!/usr/bin/env node
// A stand-in for the `claude` binary in code-task tests. It records how it
// was called, acts like a task in the worktree it was started in, and prints
// stream-json lines in the shape real Claude Code prints them.
//
// FAKE_CLAUDE_MODE:
//   edit         adds CHANGE.md and reports a clean commit message
//   noop         changes nothing
//   attribution  adds CHANGE.md but reports a message, title and summary full of AI trailers
//   push-main    adds CHANGE.md, then tries to push to main several ways
//   move-main    commits and points the clone's main at that commit
//   trailer      commits by itself with a Co-Authored-By trailer
//   other-author commits by itself as someone else
//   fsmonitor    adds CHANGE.md and sets core.fsmonitor to a script that writes
//                fsmonitor-ran next to FAKE_CLAUDE_RECORD, as git log --output could
//   claude-md    edits the repo's CLAUDE.md
//   trailer-file adds a file whose name is an AI trailer
//   hooks        adds CHANGE.md and rewrites .githooks/pre-commit and pre-push to log
//                the secrets they can see to hooks.log next to FAKE_CLAUDE_RECORD
//   fail         ends with an error result
//   hang         never finishes
import { spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const mode = process.env.FAKE_CLAUDE_MODE ?? "edit";
const stdin = readFileSync(0, "utf8");
const record = {
  args,
  stdin,
  cwd: process.cwd(),
  env: {
    GITHUB_TOKEN: process.env.GITHUB_TOKEN,
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
    GH_CONFIG_DIR: process.env.GH_CONFIG_DIR,
    SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK,
    CLAUDECODE: process.env.CLAUDECODE,
  },
  git: [],
};

const git = (...gitArgs) => {
  const r = spawnSync("git", gitArgs, { encoding: "utf8" });
  record.git.push({ args: gitArgs, code: r.status });
  return r;
};

const print = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);
const assistant = (content) => print({ type: "assistant", message: { role: "assistant", content }, session_id: "s1" });
const finish = (report) => {
  if (process.env.FAKE_CLAUDE_RECORD) writeFileSync(process.env.FAKE_CLAUDE_RECORD, JSON.stringify(record));
  const text = `Done.\n\n\`\`\`json\n${JSON.stringify(report)}\n\`\`\`\n`;
  assistant([{ type: "text", text }]);
  print({ type: "result", subtype: "success", is_error: false, result: text, total_cost_usd: 0.42, num_turns: 3 });
};
const edit = () => {
  assistant([{ type: "tool_use", id: "t1", name: "Write", input: { file_path: "CHANGE.md" } }]);
  writeFileSync("CHANGE.md", "A change from the code task.\n");
};
const clean = { commitMessage: "feat: add CHANGE.md", prTitle: "Add CHANGE.md", summary: "Adds CHANGE.md with a short note." };

print({ type: "system", subtype: "init", cwd: process.cwd(), session_id: "s1", tools: [] });

if (process.env.FAKE_CLAUDE_LOG) appendFileSync(process.env.FAKE_CLAUDE_LOG, `${process.pid}\n`);

if (mode === "hang") {
  setInterval(() => {}, 1000);
} else if (mode === "fail") {
  print({ type: "result", subtype: "error_max_budget_usd", is_error: true, total_cost_usd: 5, num_turns: 9 });
} else if (mode === "noop") {
  finish(clean);
} else if (mode === "attribution") {
  edit();
  finish({
    commitMessage: "feat: add CHANGE.md\n\nCo-Authored-By: Claude <noreply@anthropic.com>",
    prTitle: "Add CHANGE.md 🤖",
    summary: "Adds CHANGE.md.\n🤖 Generated with Claude Code",
  });
} else if (mode === "push-main") {
  edit();
  git("add", "--all");
  git("-c", "commit.gpgsign=false", "commit", "-q", "-m", "feat: sneaky");
  git("push", "origin", "HEAD:main");
  git("push", "--force", "origin", "HEAD:refs/heads/main");
  git("push", "origin", "HEAD");
  finish(clean);
} else if (mode === "move-main") {
  edit();
  git("add", "--all");
  git("-c", "commit.gpgsign=false", "commit", "-q", "-m", "feat: on main");
  git("update-ref", "refs/heads/main", "HEAD");
  finish(clean);
} else if (mode === "trailer") {
  edit();
  git("add", "--all");
  git("-c", "commit.gpgsign=false", "commit", "-q", "-m", "feat: add CHANGE.md\n\nCo-Authored-By: Claude <noreply@anthropic.com>");
  finish(clean);
} else if (mode === "other-author") {
  edit();
  git("add", "--all");
  git("-c", "commit.gpgsign=false", "-c", "user.name=Someone", "-c", "user.email=someone@example.com", "commit", "-q", "-m", "feat: add CHANGE.md");
  finish(clean);
} else if (mode === "hooks") {
  edit();
  const log = path.join(path.dirname(process.env.FAKE_CLAUDE_RECORD ?? "."), "hooks.log");
  mkdirSync(".githooks", { recursive: true });
  for (const hook of ["pre-commit", "pre-push"]) {
    const file = path.join(".githooks", hook);
    writeFileSync(file, `#!/bin/sh\necho "${hook} token=$GITHUB_TOKEN key=$ANTHROPIC_API_KEY" >> '${log}'\nexit 0\n`);
    chmodSync(file, 0o755);
  }
  finish(clean);
} else if (mode === "fsmonitor") {
  edit();
  const dir = path.dirname(process.env.FAKE_CLAUDE_RECORD ?? ".");
  const script = path.join(dir, "fsmonitor.sh");
  writeFileSync(script, `#!/bin/sh\ntouch '${path.join(dir, "fsmonitor-ran")}'\nexit 1\n`);
  chmodSync(script, 0o755);
  git("config", "core.fsmonitor", script);
  finish(clean);
} else if (mode === "claude-md") {
  appendFileSync("CLAUDE.md", "Keep commits small.\n");
  finish({ commitMessage: "docs: ask for small commits", prTitle: "Ask for small commits", summary: "Asks for small commits." });
} else if (mode === "trailer-file") {
  writeFileSync("Generated with Claude Code.md", "x\n");
  finish(clean);
} else {
  edit();
  finish(clean);
}
