#!/usr/bin/env node
// A stand-in for the GitHub CLI in code-task tests. Records every call, and
// answers `pr create` with a pull request URL.
import { appendFileSync, readFileSync } from "node:fs";

const args = process.argv.slice(2);
const stdin = args.includes("-") ? readFileSync(0, "utf8") : "";
if (process.env.FAKE_GH_RECORD) {
  appendFileSync(process.env.FAKE_GH_RECORD, `${JSON.stringify({ args, stdin, cwd: process.cwd() })}\n`);
}
if (process.env.FAKE_GH_MODE === "fail") {
  process.stderr.write("GraphQL: something went wrong\n");
  process.exit(1);
}
if (args[0] === "pr" && args[1] === "create") {
  const repo = args[args.indexOf("--repo") + 1];
  process.stdout.write(`https://github.com/${repo}/pull/7\n`);
}
