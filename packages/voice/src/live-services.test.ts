import { DoctorResultSchema } from "@assistant/mcp-server";
import { describe, expect, it } from "vitest";
import { LIVE_SERVICES, createLiveServiceChecks, parseLaunchctlPrint } from "./live-services.js";
import type { Run } from "./run.js";

/** Trimmed real `launchctl print` output, with a nested block that has its own `state`. */
const RUNNING = [
  "gui/501/com.majed.assistant.livekit = {",
  "\tactive count = 1",
  "\ttype = LaunchAgent",
  "\tstate = running",
  "\tpid = 4242",
  "\tlast exit code = (never exited)",
  "\tevent triggers = {",
  "\t\tstate = active",
  "\t}",
  "}",
].join("\n");
const STOPPED = ["gui/501/x = {", "\tstate = not running", "\tlast exit code = 1", "\tendpoints = {", "\t\tstate = running", "\t}", "}"].join("\n");

const notFound = () => Object.assign(new Error("Command failed: launchctl print"), { code: 113, stderr: 'Could not find service "x" in domain for user gui: 501' });

/** A fake launchctl: each label maps to its print output, or to "missing". */
function fakeLaunchctl(states: Record<string, string | "missing">): { run: Run; calls: string[][] } {
  const calls: string[][] = [];
  const run: Run = async (command, args) => {
    calls.push([command, ...args]);
    if (command !== "launchctl") throw new Error(`unexpected command ${command}`);
    const label = String(args[1]).split("/").at(-1)!;
    const state = states[label] ?? "missing";
    if (state === "missing") throw notFound();
    return { stdout: state, stderr: "" };
  };
  return { run, calls };
}

const allRunning = Object.fromEntries(LIVE_SERVICES.map((s) => [s.label, RUNNING]));
const answering = (status = 200): typeof fetch => async () => new Response("ok", { status });

async function results(states: Record<string, string | "missing">, fetchImpl: typeof fetch = answering()) {
  const { run, calls } = fakeLaunchctl(states);
  const checks = createLiveServiceChecks({ run, fetch: fetchImpl, uid: 501 });
  const out = await Promise.all(checks.map(async (c) => ({ name: c.name, ...DoctorResultSchema.parse(await c.run()) })));
  return { out, calls };
}

describe("live conversation services in pnpm run doctor", () => {
  it("launchctl parsing: reads the top-level state and pid, not a nested block's state", () => {
    expect(parseLaunchctlPrint(RUNNING)).toEqual({ loaded: true, running: true, pid: 4242 });
    expect(parseLaunchctlPrint(STOPPED)).toEqual({ loaded: true, running: false, lastExitCode: "1" });
  });

  it("doctor: one line for each of the LiveKit server, the worker and the page server", async () => {
    const { out, calls } = await results(allRunning);
    expect(out.map((r) => r.name)).toEqual(["live: livekit server", "live: worker", "live: page server"]);
    expect(calls.map((c) => c.join(" "))).toEqual(LIVE_SERVICES.map((s) => `launchctl print gui/501/${s.label}`));
  });

  it("doctor: running and answering is OK, with the pid and port", async () => {
    const { out } = await results(allRunning);
    expect(out.every((r) => r.status === "ok")).toBe(true);
    expect(out[0]?.detail).toBe("running (pid 4242), answering on 127.0.0.1:7880");
  });

  it("doctor: a service that is not installed is a warning that says how to install it, not a failure", async () => {
    const { out } = await results({});
    for (const line of out) {
      expect(line.status).toBe("skip");
      expect(line.detail).toMatch(/^WARNING: .*not installed/);
      expect(line.fix).toBe("run: pnpm --filter @assistant/voice-live run services:install");
    }
  });

  it("doctor: installed but stopped is a failure with its last exit code and where its log is", async () => {
    const { out } = await results({ ...allRunning, "com.majed.assistant.voice-live-worker": STOPPED });
    const worker = out.find((r) => r.name === "live: worker");
    expect(worker).toMatchObject({ status: "fail", detail: "the live voice worker is installed but not running (last exit: 1)" });
    expect(worker?.fix).toContain("data/voice-live-worker.log");
  });

  it("doctor: running but not answering on its port is a failure", async () => {
    const { out } = await results(allRunning, async () => {
      throw new TypeError("fetch failed");
    });
    expect(out.every((r) => r.status === "fail" && r.detail.includes("does not answer"))).toBe(true);
  });

  it("doctor: a worker that answers 503 is running but not connected to the LiveKit server", async () => {
    const { out } = await results(allRunning, answering(503));
    expect(out.find((r) => r.name === "live: worker")).toMatchObject({ status: "fail", detail: "the live voice worker is running but not connected to the LiveKit server" });
  });

  it("doctor: probes stay on 127.0.0.1", () => {
    for (const service of LIVE_SERVICES) expect(new URL(service.probe).hostname).toBe("127.0.0.1");
  });
});
