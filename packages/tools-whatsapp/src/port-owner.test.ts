import { describe, expect, it } from "vitest";
import { listenerIsBrain, parseLaunchctlPid } from "./port-owner.js";

/** pid -> [parent pid, executable name], as the kernel would report them. This Mac's real chain is 18463 -> 18300 -> 18042 -> 17594. */
const procs: Record<number, [number, string]> = {
  18463: [18300, "node"],
  18300: [18042, "node"],
  18042: [17594, "node"],
  17594: [1, "node"],
  // A tool the brain started for other work: Claude Code, and a test run under it.
  20001: [18463, "claude"],
  20002: [20001, "node"],
  // A chain through sh, and one too long.
  30001: [30002, "node"],
  30002: [17594, "sh"],
  40001: [40002, "node"],
  40002: [40003, "node"],
  40003: [40004, "node"],
  40004: [40005, "node"],
  40005: [17594, "node"],
  // Unrelated, and a loop.
  50001: [1, "node"],
  60001: [60001, "node"],
};
const facts = (servesApi: number[] = [18463, 30001, 40001, 20002, 50001, 60001], brain: number | undefined = 17594) => ({
  brain,
  parentOf: (pid: number) => procs[pid]?.[0],
  nameOf: (pid: number) => procs[pid]?.[1],
  servesApi: (pid: number) => servesApi.includes(pid),
});

describe("port owner: is it the brain launchd started", () => {
  it("port owner: this Mac's real chain (node, node, node up to launchd's pid) is the brain", () => {
    expect(listenerIsBrain(18463, facts())).toBe(true);
  });

  it("port owner: a launcher chain through sh still counts", () => {
    expect(listenerIsBrain(30001, facts())).toBe(true);
  });

  it("port owner: a tool the brain started for other work (Claude Code, a test run) is not the brain, even as a descendant", () => {
    expect(listenerIsBrain(20002, facts())).toBe(false);
    expect(listenerIsBrain(20001, facts([20001]))).toBe(false);
  });

  it("port owner: more than 4 hops up to launchd's pid is not the brain", () => {
    expect(listenerIsBrain(40001, facts())).toBe(false);
  });

  it("port owner: a process that does not also serve the brain's API port is not the brain", () => {
    expect(listenerIsBrain(18463, facts([]))).toBe(false);
  });

  it("port owner: no brain under launchd, an unrelated process, an unknown parent or a loop is not the brain", () => {
    expect(listenerIsBrain(18463, { ...facts(), brain: undefined })).toBe(false);
    expect(listenerIsBrain(18463, facts(undefined, 1))).toBe(false);
    expect(listenerIsBrain(50001, facts())).toBe(false);
    expect(listenerIsBrain(99999, facts([99999]))).toBe(false);
    expect(listenerIsBrain(60001, facts())).toBe(false);
  });

  it("launchctl: reads the running job's pid from its own lines only", () => {
    expect(parseLaunchctlPid("gui/501/com.majed.assistant.brain = {\n\tstate = running\n\tprogram = /x\n\tpid = 17594\n\tendpoints = {\n\t\tpid = 9\n\t}\n}")).toBe(17594);
    expect(parseLaunchctlPid("x = {\n\tstate = not running\n\tpid = 17594\n}")).toBeUndefined();
    expect(parseLaunchctlPid("x = {\n\tstate = running\n\tsub = {\n\t\tpid = 9\n\t}\n}")).toBeUndefined();
    expect(parseLaunchctlPid("Could not find service")).toBeUndefined();
  });
});
