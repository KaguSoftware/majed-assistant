import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fakeHost } from "@assistant/mcp-server/testing";
import { afterEach, describe, expect, it } from "vitest";
import { loadRepos, loadSettings } from "./config.js";

let dir: string | undefined;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

function file(content: string): string {
  dir = mkdtempSync(path.join(tmpdir(), "code-tasks-config-"));
  const f = path.join(dir, "repos.json");
  writeFileSync(f, content);
  return f;
}

describe("config", () => {
  it("repo list: a missing file is an empty list", async () => {
    expect(await loadRepos("/nonexistent/repos.json")).toEqual([]);
  });

  it("repo list: reads repos and defaults the base branch to main", async () => {
    const repos = await loadRepos(file(JSON.stringify({ repos: [{ name: "touchpadel", path: "/Users/m/TouchPadel", github: "KaguSoftware/touchpadel" }] })));
    expect(repos).toEqual([{ name: "touchpadel", path: "/Users/m/TouchPadel", github: "KaguSoftware/touchpadel", baseBranch: "main" }]);
  });

  it("repo list: refuses relative paths, bad names, duplicates and broken JSON", async () => {
    const bad = [
      { repos: [{ name: "a", path: "relative/path", github: "o/r" }] },
      { repos: [{ name: "Bad Name", path: "/a", github: "o/r" }] },
      { repos: [{ name: "a", path: "/a", github: "not-owner-slash-repo" }] },
      { repos: [{ name: "a", path: "/a", github: "o/r" }, { name: "a", path: "/b", github: "o/s" }] },
      { repos: [{ name: "a", path: "/a", github: "o/r", allowedBash: ["rm -rf /"] }] },
    ];
    for (const content of bad) await expect(loadRepos(file(JSON.stringify(content))), JSON.stringify(content)).rejects.toThrow(/not a valid repo list/);
    await expect(loadRepos(file("{"))).rejects.toThrow(/not valid JSON/);
  });

  it("settings: defaults, and env vars by name", () => {
    const defaults = loadSettings(fakeHost({ dataDir: "/data" }));
    expect(defaults).toMatchObject({
      reposFile: "/data/code-tasks/repos.json",
      claudeBin: "claude",
      ghBin: "gh",
      timeoutMs: 30 * 60_000,
      maxBudgetUsd: 5,
      dir: "/data/code-tasks",
    });
    const custom = loadSettings(fakeHost({ envVars: { CLAUDE_BIN: "/opt/claude", CODE_TASKS_TIMEOUT_MS: "600000", CODE_TASKS_MAX_BUDGET_USD: "2.5" } }));
    expect(custom).toMatchObject({ claudeBin: "/opt/claude", timeoutMs: 600_000, maxBudgetUsd: 2.5 });
    expect(() => loadSettings(fakeHost({ envVars: { CODE_TASKS_TIMEOUT_MS: "5" } }))).toThrow(/Invalid code-tasks settings/);
  });
});
