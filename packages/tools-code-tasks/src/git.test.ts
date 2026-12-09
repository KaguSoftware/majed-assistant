import { execFileSync, spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { branchFor, BRANCH_PATTERN, isolatedGitEnv, sandboxEnv } from "./git.js";
import { ISOLATED_GIT, makeRepoFixture } from "./testing/fixture.js";

let cleanup: (() => void) | undefined;
afterEach(() => cleanup?.());

describe("git", () => {
  it("branch names: assistant/<first words>-<short id>, always a valid task branch", () => {
    const id = "a1b2c3d4-0000-4000-8000-000000000000";
    expect(branchFor("Fix the booking time bug from issue 42", id)).toBe("assistant/fix-the-booking-time-bug-from-a1b2c3");
    expect(branchFor("!!!", id)).toBe("assistant/task-a1b2c3");
    expect(branchFor("Ünïcödé — and $(rm -rf /) `x`", id)).toBe("assistant/unicode-and-rm-rf-x-a1b2c3");
    for (const text of ["main", "x".repeat(300), "--force", "../../main"]) expect(branchFor(text, id)).toMatch(BRANCH_PATTERN);
  });

  it("sandbox env: drops tokens, keys, passwords and the ssh agent, and points gh at an empty config", () => {
    const env = sandboxEnv(
      {
        PATH: "/usr/bin",
        HOME: "/Users/x",
        GITHUB_TOKEN: "t",
        GH_TOKEN: "t",
        ANTHROPIC_API_KEY: "k",
        SUPABASE_SERVICE_ROLE_KEY: "k",
        DB_PASSWORD: "p",
        SSH_AUTH_SOCK: "/tmp/agent",
        CLAUDECODE: "1",
        GIT_CONFIG_PARAMETERS: "'core.hooksPath'='/x'",
      },
      "/tmp/empty-gh",
    );
    expect(env.PATH).toBe("/usr/bin");
    expect(env.HOME).toBe("/Users/x");
    for (const name of ["GITHUB_TOKEN", "GH_TOKEN", "ANTHROPIC_API_KEY", "SUPABASE_SERVICE_ROLE_KEY", "DB_PASSWORD", "SSH_AUTH_SOCK", "CLAUDECODE", "GIT_CONFIG_PARAMETERS"]) {
      expect(env[name], name).toBeUndefined();
    }
    expect(env.GH_CONFIG_DIR).toBe("/tmp/empty-gh");
  });

  it("sandbox env: code the task runs reads no system or global git config, so no credential helper from them", () => {
    const env = isolatedGitEnv(sandboxEnv({ PATH: "/usr/bin", HOME: "/Users/x" }, "/tmp/empty-gh"));
    expect(env.GIT_CONFIG_NOSYSTEM).toBe("1");
    expect(env.GIT_CONFIG_GLOBAL).toBe("/dev/null");
    expect(env.GIT_CONFIG_KEY_0).toBeDefined();
    expect(env.PATH).toBe("/usr/bin");
  });

  it("sandbox env: every git push from inside a task fails and origin does not change", () => {
    const fx = makeRepoFixture();
    cleanup = fx.cleanup;
    const before = fx.sha(fx.origin, "refs/heads/main");
    writeFileSync(path.join(fx.clone, "x.txt"), "x");
    fx.git(fx.clone, "add", "x.txt");
    fx.git(fx.clone, "commit", "-q", "-m", "x");
    const env = sandboxEnv({ ...process.env, ...ISOLATED_GIT }, "/tmp/empty-gh");
    for (const args of [["push", "origin", "main"], ["push", "--force", "origin", "HEAD:main"], ["push", fx.origin, "HEAD:main"], ["push", `file://${fx.origin}`, "HEAD:main"]]) {
      const r = spawnSync("git", ["-C", fx.clone, ...args], { env, encoding: "utf8" });
      expect(r.status, `git ${args.join(" ")} succeeded`).not.toBe(0);
    }
    expect(fx.sha(fx.origin, "refs/heads/main")).toBe(before);
    // The runner's own environment can still push (it pushes the task branch).
    execFileSync("git", ["-C", fx.clone, "push", "-q", "origin", "HEAD:refs/heads/assistant/check-abc123"], { env: { ...process.env, ...ISOLATED_GIT } });
    expect(fx.sha(fx.origin, "refs/heads/assistant/check-abc123")).not.toBe("");
  });
});
