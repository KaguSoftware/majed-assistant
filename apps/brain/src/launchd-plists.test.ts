import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { AGENTS, renderPlist } from "./autostart.js";
import { REPO_ROOT } from "./config.js";

/**
 * pnpm's own commands. `pnpm <name>` runs pnpm's command, not a package script of that name, even when the package
 * has one (15 Dec: the updater agent ran `pnpm update` and bumped dependencies). A script with one of these names
 * must be called as `pnpm run <name>`. Names that are not here (brain, doctor, login) are safe without `run`.
 */
const PNPM_BUILTINS = [
  "update", "up", "upgrade", "install", "i", "add", "remove", "rm", "uninstall", "link", "ln", "unlink", "test", "t", "start", "exec", "dlx",
  "publish", "outdated", "audit", "prune", "rebuild", "rb", "store", "import", "patch", "patch-commit", "fetch", "list", "ls", "why", "init",
  "create", "deploy", "dedupe", "pack", "licenses", "doctor", "env", "setup", "root", "bin", "config", "cache", "login", "logout", "restart", "stop",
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

/** The pnpm command word: the first argument after pnpm that is not a flag or a flag's value. */
export function pnpmCommand(args: string[]): string | undefined {
  const rest = args.slice(1);
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a === "--filter" || a === "-F" || a === "--dir" || a === "-C") i++;
    else if (!a.startsWith("-")) return a;
  }
  return undefined;
}

function pnpmInvocations(plist: string): Array<{ args: string[]; command: string; script: string | undefined }> {
  const args = programArguments(plist);
  if (args[0] !== "PNPM_PATH" && !/(^|\/)pnpm$/.test(args[0] ?? "")) return [];
  const command = pnpmCommand(args);
  if (!command) return [];
  const rest = args.slice(args.indexOf(command) + 1);
  return [{ args, command, script: command === "run" ? rest[0] : command }];
}

describe("launchd plists", () => {
  it("launchd: the plist scan finds the agents it should check", () => {
    const names = plistsOnDisk().map((p) => path.basename(p));
    expect(names).toContain("com.majed.assistant.updater.plist");
    expect(names).toContain("com.majed.assistant.brain.plist");
  });

  it("launchd: the updater agent runs the brain's update script, not pnpm's own update", () => {
    for (const file of plistsOnDisk()) {
      for (const { command, script } of pnpmInvocations(readFileSync(file, "utf8"))) {
        const collides = PNPM_BUILTINS.includes(command);
        expect(collides, `${path.basename(file)} runs \`pnpm ${command}\`, which is pnpm's own command, not the package script; use \`pnpm run ${script}\``).toBe(false);
      }
    }
  });

  it("launchd: every agent that autostart installs calls its pnpm script unambiguously", () => {
    for (const agent of AGENTS) {
      const out = renderPlist(readFileSync(path.join(REPO_ROOT, agent.template), "utf8"), { REPO_PATH: "/r", PNPM_PATH: "/bin/pnpm", PATH_VALUE: "/bin" });
      for (const { command } of pnpmInvocations(out.replace("/bin/pnpm", "PNPM_PATH"))) {
        expect(PNPM_BUILTINS.includes(command), `${agent.label}: pnpm ${command}`).toBe(false);
      }
    }
  });

  it("launchd: a plist that runs `pnpm update` is caught, and `pnpm run update` is not", () => {
    const wrap = (words: string[]) => `<key>ProgramArguments</key><array>${["PNPM_PATH", "--silent", "--filter", "brain", ...words].map((w) => `<string>${w}</string>`).join("")}</array>`;
    expect(pnpmInvocations(wrap(["update"]))[0]?.command).toBe("update");
    expect(pnpmInvocations(wrap(["run", "update"]))[0]?.command).toBe("run");
    expect(pnpmInvocations(wrap(["run", "update"]))[0]?.script).toBe("update");
  });
});
