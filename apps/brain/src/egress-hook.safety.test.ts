import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { EGRESS_HOOK } from "./claude-code.js";

let server: Server | undefined;
afterEach(() => {
  server?.close();
  server = undefined;
});

/** A stand-in for the brain's /egress route. Returns its URL and the requests it saw. */
async function fakeBrain(status: number, body: unknown) {
  const seen: Array<{ auth: string | undefined; body: string }> = [];
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      seen.push({ auth: req.headers.authorization, body: raw });
      res.statusCode = status;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(body));
    });
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as { port: number };
  return { url: `http://127.0.0.1:${port}/egress`, seen };
}

function runHook(env: Record<string, string>): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [EGRESS_HOOK], { env: { PATH: process.env["PATH"] ?? "", ...env } });
    let stderr = "";
    child.stderr.on("data", (c: Buffer) => (stderr += c.toString()));
    child.on("close", (code) => resolve({ code, stderr }));
    child.stdin.end(JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "WebSearch", tool_input: { query: "x" } }));
  });
}

describe("safety: the egress hook for Claude's built-in tools", () => {
  it("egress hook: lets the tool run when the brain allows it, sending the run token", async () => {
    const brain = await fakeBrain(200, { allowed: true });
    const result = await runHook({ BRAIN_EGRESS_URL: brain.url, BRAIN_RUN_TOKEN: "tok-1" });
    expect(result.code).toBe(0);
    expect(brain.seen).toEqual([{ auth: "Bearer tok-1", body: '{"tool":"WebSearch"}' }]);
  });

  it("egress hook: blocks with exit 2 and passes the brain's reason to Claude", async () => {
    const brain = await fakeBrain(200, { allowed: false, reason: "Blocked: private conversation." });
    const result = await runHook({ BRAIN_EGRESS_URL: brain.url, BRAIN_RUN_TOKEN: "tok-1" });
    expect(result).toEqual({ code: 2, stderr: "Blocked: private conversation." });
  });

  it("egress hook: blocks when the brain refuses the token", async () => {
    const brain = await fakeBrain(401, { allowed: false, reason: "Blocked: no active run for this token." });
    expect((await runHook({ BRAIN_EGRESS_URL: brain.url, BRAIN_RUN_TOKEN: "old" })).code).toBe(2);
  });

  it("egress hook: blocks when the brain cannot be reached", async () => {
    const result = await runHook({ BRAIN_EGRESS_URL: "http://127.0.0.1:9/egress", BRAIN_RUN_TOKEN: "tok-1" });
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("could not reach the assistant");
  });

  it("egress hook: blocks when it was not given the brain's address", async () => {
    expect((await runHook({})).code).toBe(2);
  });

  it("egress hook: a response that is not exactly allowed: true blocks", async () => {
    const brain = await fakeBrain(200, { allowed: "yes" });
    expect((await runHook({ BRAIN_EGRESS_URL: brain.url, BRAIN_RUN_TOKEN: "tok-1" })).code).toBe(2);
  });
});
