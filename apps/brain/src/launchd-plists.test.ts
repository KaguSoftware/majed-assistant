import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { AGENTS, renderPlist } from "./autostart.js";
import { REPO_ROOT } from "./config.js";

/**
 * pnpm's own commands, checked against pnpm 10.12.1 on this Mac. `pnpm <name>` runs pnpm's command, not a package
 * script of that name, even when the package has one (15 Dec: the updater agent ran `pnpm update` and bumped
 * dependencies). A script with one of these names must be called as `pnpm run <name>`. Names that are not here
 * (such as brain) are safe without `run`; doctor is a built-in too, so it is in the list. `test`, `t`, `start`, `stop`, `login` and
 * `logout` are left out: pnpm runs a same-named script for them.
 */
const PNPM_BUILTINS = [
  "update", "up", "upgrade", "install", "i", "add", "remove", "rm", "uninstall", "un", "link", "ln", "unlink", "exec", "dlx",
  "publish", "outdated", "audit", "prune", "rebuild", "rb", "store", "import", "patch", "patch-commit", "patch-remove", "fetch", "list", "ls", "la", "ll",
  "why", "init", "create", "deploy", "dedupe", "pack", "licenses", "doctor", "env", "setup", "root", "bin", "config", "c", "get", "set", "cache",
  "restart", "help", "approve-builds", "ignored-builds", "server", "cat-file", "cat-index", "find-hash", "completion", "recursive", "m", "multi",
  "it", "uni", "install-test", "dislink", "self-update",
];

/** Flags pnpm documents as taking a value in the next word (`--flag=value` carries its own). */
const VALUE_FLAGS = [
  "--filter", "-F", "--filter-prod", "--dir", "-C", "--workspace-dir", "--reporter", "--loglevel", "--test-pattern", "--changed-files-ignore-pattern",
  "--workspace-concurrency", "--network-concurrency", "--child-concurrency", "--registry", "--store-dir", "--virtual-store-dir", "--modules-dir",
  "--cache-dir", "--global-dir", "--pnpmfile", "--lockfile-dir", "--use-node-version", "--node-linker", "--package-import-method", "--resolution-mode", "--fetch-retries", "--config",
];

function plistsOnDisk(): string[] {
  const found: string[] = [];
  for (const top of ["apps", "packages"]) {
    for (const entry of readdirSync(path.join(REPO_ROOT, top), { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const dir = path.join(REPO_ROOT, top, entry.name, "launchd");
      try {
        for (const f of readdirSync(dir)) if (f.endsWith(".plist")) found.push(path.join(dir, f));
      } catch {
        // no launchd folder in this package
      }
    }
  }
  return found;
}

function programArguments(plist: string): string[] {
  const block = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(plist)?.[1] ?? "";
  return [...block.matchAll(/<string>([\s\S]*?)<\/string>/g)].map((m) => m[1]!);
}

/** The pnpm command word of one invocation: the first word after pnpm that is not a flag or a flag's value. */
export function pnpmCommand(words: string[]): string | undefined {
  for (let i = 0; i < words.length; i++) {
    const w = words[i]!;
    if (VALUE_FLAGS.includes(w)) i++;
    else if (!w.startsWith("-")) return w;
  }
  return undefined;
}

/** Every pnpm invocation in a plist's command, also inside `sh -c "..."`, behind `env` or `npx`, with or without a path. */
function pnpmInvocations(plist: string): Array<{ command: string; script: string | undefined }> {
  const args = programArguments(plist);
  const shell = /(^|\/)(sh|bash|zsh)$/.test(args[0] ?? "") ? args.indexOf("-c") : -1;
  const text = shell >= 0 ? args.slice(shell + 1).join("\n") : args.join(" ");
  const found: Array<{ command: string; script: string | undefined }> = [];
  for (const segment of text.split(/[;&|()\n]+/)) {
    const words = segment.trim().split(/\s+/).map((w) => w.replace(/^["']|["']$/g, ""));
    const at = words.findIndex((w) => /(^|\/)pnpm$/.test(w) || w === "PNPM_PATH");
    if (at < 0) continue;
    const rest = words.slice(at + 1);
    const command = pnpmCommand(rest);
    if (!command) continue;
    found.push({ command, script: command === "run" ? pnpmCommand(rest.slice(rest.indexOf("run") + 1)) : command });
  }
  return found;
}

const wrap = (...words: string[]) => `<key>ProgramArguments</key><array>${words.map((w) => `<string>${w}</string>`).join("")}</array>`;

describe("launchd plists", () => {
  it("launchd: the plist scan finds the agents it should check", () => {
    const names = plistsOnDisk().map((p) => path.basename(p));
    expect(names).toContain("com.majed.assistant.updater.plist");
    expect(names).toContain("com.majed.assistant.brain.plist");
  });

  it("launchd: no agent plist calls a pnpm built-in without run, so the updater runs the brain's update script", () => {
    for (const file of plistsOnDisk()) {
      for (const { command, script } of pnpmInvocations(readFileSync(file, "utf8"))) {
        const collides = PNPM_BUILTINS.includes(command);
        expect(collides, `${path.basename(file)} runs \`pnpm ${command}\`, which is pnpm's own command, not the package script; use \`pnpm run ${script}\``).toBe(false);
      }
    }
  });

  it("launchd: every plist autostart installs, once filled in, calls no pnpm built-in without run", () => {
    for (const agent of AGENTS) {
      const out = renderPlist(readFileSync(path.join(REPO_ROOT, agent.template), "utf8"), { REPO_PATH: "/r", PNPM_PATH: "/bin/pnpm", PATH_VALUE: "/bin" });
      for (const { command } of pnpmInvocations(out.replace("/bin/pnpm", "PNPM_PATH"))) {
        expect(PNPM_BUILTINS.includes(command), `${agent.label}: pnpm ${command}`).toBe(false);
      }
    }
  });

  it("launchd parser: reads `pnpm update` as pnpm's own command and `pnpm run update` as the script", () => {
    expect(pnpmInvocations(wrap("PNPM_PATH", "--silent", "--filter", "brain", "update"))[0]?.command).toBe("update");
    expect(pnpmInvocations(wrap("PNPM_PATH", "--silent", "--filter", "brain", "run", "update"))[0]).toEqual({ command: "run", script: "update" });
  });

  it("launchd parser: skips the value of every flag that takes one before the command", () => {
    for (const flags of [["--reporter", "silent"], ["--loglevel", "error"], ["--workspace-dir", "/x"], ["--dir", "/x"], ["-C", "/x"], ["-F", "brain"], ["--filter-prod", "brain"], ["--cache-dir", "/x"], ["--global-dir", "/x"], ["--pnpmfile", "/x"]]) {
      expect(pnpmInvocations(wrap("/bin/pnpm", ...flags, "update"))[0]?.command, flags.join(" ")).toBe("update");
    }
  });

  it("launchd parser: finds pnpm inside sh -c, behind env and npx, and with a full path", () => {
    expect(pnpmInvocations(wrap("/bin/sh", "-c", "cd /r && /opt/homebrew/bin/pnpm --silent update"))[0]?.command).toBe("update");
    expect(pnpmInvocations(wrap("/bin/sh", "-c", `cd /r && "pnpm" update`))[0]?.command).toBe("update");
    expect(pnpmInvocations(wrap("/bin/sh", "-c", `'/opt/homebrew/bin/pnpm' --silent update`))[0]?.command).toBe("update");
    expect(pnpmInvocations(wrap("/usr/bin/env", "FOO=1", "pnpm", "update"))[0]?.command).toBe("update");
    expect(pnpmInvocations(wrap("/usr/bin/env", "pnpm", "--filter", "brain", "update"))[0]?.command).toBe("update");
    expect(pnpmInvocations(wrap("/usr/bin/npx", "pnpm", "update"))[0]?.command).toBe("update");
  });

  it("launchd builtin list: names pnpm runs as scripts are not flagged, and doctor is", () => {
    for (const name of ["test", "start", "stop", "login", "logout", "brain"]) expect(PNPM_BUILTINS, name).not.toContain(name);
    for (const name of ["doctor", "update", "approve-builds", "self-update", "install-test", "uni"]) expect(PNPM_BUILTINS, name).toContain(name);
  });

  it("launchd comments: no plist tells me to run `pnpm doctor`, which is pnpm's own command", () => {
    for (const file of [...plistsOnDisk()]) expect(readFileSync(file, "utf8"), path.basename(file)).not.toMatch(/pnpm doctor/);
  });
});
