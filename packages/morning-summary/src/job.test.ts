import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Run } from "@assistant/voice";
import { describe, expect, it } from "vitest";
import { JOB_LABEL, TEMPLATE_DIR, createJobCheck, installCommands, installJob, renderPlist } from "./job.js";

/** plutil is macOS only; on a Linux CI runner the tests that run it are skipped, and they still run on the Mac before every commit. */
const itWithPlutil = it.skipIf(!existsSync("/usr/bin/plutil"));
const template = () => readFile(join(TEMPLATE_DIR, `${JOB_LABEL}.plist`), "utf8");

describe("morning summary job: the plist", () => {
  it("morning summary job: fills in the repo path, even one with a space, inside quotes", async () => {
    const out = renderPlist(await template(), "/Users/m/All repos/assistant");
    expect(out).not.toContain("REPO_PATH");
    expect(out).toContain('ENV="/Users/m/All repos/assistant/.env.local"');
  });

  it("morning summary job: a repo path the shell would act on is refused", async () => {
    expect(() => renderPlist("REPO_PATH", '/tmp/a"; rm -rf ~; "')).toThrow(/cannot take/);
    expect(() => renderPlist("REPO_PATH", "/tmp/$(whoami)")).toThrow(/cannot take/);
  });

  it("morning summary job: the install commands boot out, then bootstrap", () => {
    expect(installCommands(501, "/agents")).toEqual([
      ["launchctl", "bootout", `gui/501/${JOB_LABEL}`],
      ["launchctl", "bootstrap", "gui/501", `/agents/${JOB_LABEL}.plist`],
    ]);
  });
});

describe("morning summary job: install command", () => {
  itWithPlutil("morning summary job: --dry-run writes a valid plist to a temp folder and touches neither launchctl nor LaunchAgents", async () => {
    const out = await mkdtemp(join(tmpdir(), "ms-job-test-"));
    const agents = await mkdtemp(join(tmpdir(), "ms-agents-test-"));
    const lines: string[] = [];
    const calls: string[] = [];
    const run: Run = async (command, args) => {
      calls.push(command);
      if (command === "/usr/bin/plutil") return promisify(execFile)(command, [...args]);
      throw new Error("dry-run must not run " + command);
    };
    try {
      const result = await installJob({ mode: "dry-run", run, repoDir: "/Users/m/All repos/assistant", agentsDir: agents, outDir: out, uid: 501, log: (l) => lines.push(l) });
      expect(calls).toEqual(["/usr/bin/plutil"]);
      expect(existsSync(result.written[0]!)).toBe(true);
      expect(existsSync(join(agents, `${JOB_LABEL}.plist`))).toBe(false);
      expect(lines.join("\n")).toContain("launchctl bootstrap gui/501");
    } finally {
      await rm(out, { recursive: true, force: true });
      await rm(agents, { recursive: true, force: true });
    }
  });
});

const printOut = (extra: string) => `${JOB_LABEL} = {\n\tstate = not running\n${extra}}\n`;
const runWith = (result: string | { code: number; stderr: string }): Run => async () => {
  if (typeof result === "string") return { stdout: result, stderr: "" };
  throw Object.assign(new Error("launchctl failed"), result);
};

describe("morning summary job: doctor line", () => {
  it("morning summary job doctor: not installed warns and names the install command", async () => {
    const r = await createJobCheck({ run: runWith({ code: 113, stderr: "Could not find service" }), uid: 501 }).run();
    expect(r.detail).toMatch(/not installed/);
    expect(r.fix).toContain("job:install");
    expect(r.status).not.toBe("ok");
  });
  it("morning summary job doctor: installed and idle between ticks is ok", async () => {
    expect((await createJobCheck({ run: runWith(printOut("\tlast exit code = 0\n")), uid: 501 }).run()).status).toBe("ok");
  });
  it("morning summary job doctor: a last run that exited with an error fails", async () => {
    expect((await createJobCheck({ run: runWith(printOut("\tlast exit code = 7\n")), uid: 501 }).run()).status).toBe("fail");
  });
});
