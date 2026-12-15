import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SIGN = fileURLToPath(new URL("../../../helpers/sign.sh", import.meta.url));

/**
 * Runs helpers/sign.sh in a throwaway repo, with fake codesign, xattr and tccutil on PATH that only record their
 * arguments. Returns the identity codesign was asked to sign with.
 */
function signWith(opts: { envFile?: string; envVar?: string }) {
  const root = mkdtempSync(path.join(tmpdir(), "sign-"));
  mkdirSync(path.join(root, "helpers"));
  copyFileSync(SIGN, path.join(root, "helpers", "sign.sh"));
  if (opts.envFile !== undefined) writeFileSync(path.join(root, ".env.local"), opts.envFile);
  const helper = path.join(root, "packages", "voice", "helper");
  mkdirSync(path.join(helper, ".build", "Fake.app"), { recursive: true });
  const bin = path.join(root, "bin");
  mkdirSync(bin);
  const calls = path.join(root, "calls.log");
  const fake = (name: string, body = "") => {
    writeFileSync(path.join(bin, name), `#!/bin/sh\necho "${name} $*" >> "${calls}"\n${body}\n`);
    chmodSync(path.join(bin, name), 0o755);
  };
  fake("codesign", `case "$*" in *-r-*) echo '# designated => identifier "x"' >&2;; esac`);
  fake("xattr");
  fake("tccutil");
  const env: NodeJS.ProcessEnv = { PATH: `${bin}:/usr/bin:/bin` };
  if (opts.envVar !== undefined) env.SIGN_IDENTITY = opts.envVar;
  execFileSync("/bin/sh", ["../../../helpers/sign.sh", ".build/Fake.app", "com.example.fake", "Microphone"], { cwd: helper, env, stdio: "pipe" });
  const sign = readFileSync(calls, "utf8").split("\n").find((l) => l.startsWith("codesign --force"));
  return sign?.match(/--sign (.*) --identifier/)?.[1];
}

describe("helper signing script", () => {
  it("sign.sh: uses SIGN_IDENTITY from .env.local when it isn't in the environment, so rebuilds keep their permissions", () => {
    expect(signWith({ envFile: 'OTHER=1\nSIGN_IDENTITY="Majed Assistant Local"\n' })).toBe("Majed Assistant Local");
  });

  it("sign.sh: reads an unquoted SIGN_IDENTITY from .env.local", () => {
    expect(signWith({ envFile: "SIGN_IDENTITY=Local Id\n" })).toBe("Local Id");
  });

  it("sign.sh: SIGN_IDENTITY in the environment wins over .env.local", () => {
    expect(signWith({ envFile: 'SIGN_IDENTITY="From File"\n', envVar: "From Env" })).toBe("From Env");
  });

  it("sign.sh: signs ad hoc when SIGN_IDENTITY is set nowhere", () => {
    expect(signWith({})).toBe("-");
  });
});
