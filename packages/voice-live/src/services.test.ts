import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { LIVE_SERVICES, WORKER_HEALTH_PORT, type Run } from "@assistant/voice";
import { afterEach, describe, expect, it } from "vitest";
import { INSTALL_ORDER, TEMPLATE_DIR, installCommands, installServices, pathValue, renderPlist, type PlistValues } from "./install-services.js";
import { SERVER_SETTINGS } from "./worker.js";

const exec = promisify(execFile);

/** plutil is macOS only; on a Linux CI runner the tests that read a plist through it are skipped, and they still run on the Mac before every commit. */
const itWithPlutil = it.skipIf(!existsSync("/usr/bin/plutil"));

const VALUES: PlistValues = {
  REPO_PATH: "/Users/majed/Desktop/All repos/majed-assistant",
  PNPM_PATH: "/Users/majed/.local/bin/pnpm",
  LIVEKIT_SERVER_PATH: "/opt/homebrew/bin/livekit-server",
  PATH_VALUE: "/Users/majed/.local/bin:/opt/homebrew/bin:/usr/bin:/bin",
};

const template = (label: string) => readFile(join(TEMPLATE_DIR, `${label}.plist`), "utf8");

/** Reads a plist through plutil, as launchd would. */
async function plistJson(text: string): Promise<Record<string, any>> {
  const dir = await mkdtemp(join(tmpdir(), "plist-test-"));
  try {
    await writeFile(join(dir, "p.plist"), text);
    return JSON.parse((await exec("/usr/bin/plutil", ["-convert", "json", "-o", "-", join(dir, "p.plist")])).stdout);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * A fake system: `which` finds the tools, plutil succeeds, launchctl keeps a set of loaded
 * labels (a booted-out job lingers for `lingers` prints, as launchd does while it stops),
 * lsof reports `held` ports, and ps gives the process tree.
 */
function fakeSystem(options: { missing?: string[]; loaded?: Record<string, number>; held?: Record<number, number>; tree?: string; lingers?: number } = {}): { run: Run; calls: string[][]; loaded: Map<string, number> } {
  const calls: string[][] = [];
  const loaded = new Map(Object.entries(options.loaded ?? {}));
  const leaving = new Map<string, number>();
  const run: Run = async (command, args) => {
    calls.push([command, ...args]);
    const a = args.map(String);
    if (command === "/usr/bin/which") {
      if ((options.missing ?? []).includes(a[0]!)) throw new Error("not found");
      return { stdout: { pnpm: VALUES.PNPM_PATH, "livekit-server": VALUES.LIVEKIT_SERVER_PATH, node: "/usr/local/bin/node" }[a[0]!] + "\n", stderr: "" };
    }
    if (command === "launchctl") {
      const label = a.at(-1)!.split("/").at(-1)!.replace(/\.plist$/, "");
      if (a[0] === "print") {
        const left = leaving.get(label);
        if (left !== undefined) {
          if (left > 0) {
            leaving.set(label, left - 1);
            return { stdout: "\tstate = not running\n", stderr: "" };
          }
          leaving.delete(label);
        }
        if (!loaded.has(label)) throw Object.assign(new Error("Could not find service"), { code: 113 });
        return { stdout: `\tstate = running\n\tpid = ${loaded.get(label)}\n`, stderr: "" };
      }
      if (a[0] === "bootout") {
        if (!loaded.has(label)) throw Object.assign(new Error("Boot-out failed: 3: No such process"), { code: 3 });
        loaded.delete(label);
        leaving.set(label, options.lingers ?? 0);
      }
      if (a[0] === "bootstrap") {
        if (leaving.has(label)) throw new Error("Bootstrap failed: 5: Input/output error");
        loaded.set(label, 9000 + loaded.size);
      }
      return { stdout: "", stderr: "" };
    }
    if (command === "/usr/sbin/lsof") {
      const port = Number(/:(\d+)/.exec(a.find((x) => x.startsWith("-i"))!)![1]);
      const pid = options.held?.[port];
      if (!pid) throw Object.assign(new Error("exit 1"), { code: 1 });
      return { stdout: `${pid}\n`, stderr: "" };
    }
    if (command === "/bin/ps") {
      if (a.includes("pid=,ppid=")) return { stdout: options.tree ?? "", stderr: "" };
      return { stdout: "node\n", stderr: "" };
    }
    return { stdout: "", stderr: "" };
  };
  return { run, calls, loaded };
}

const noSleep = async () => undefined;

const temps: string[] = [];
afterEach(async () => {
  for (const dir of temps.splice(0)) await rm(dir, { recursive: true, force: true });
});
async function temp() {
  const dir = await mkdtemp(join(tmpdir(), "voice-live-services-test-"));
  temps.push(dir);
  return dir;
}

describe("launchd services", () => {
  it("plists: there is one template for each service pnpm run doctor checks, named after its label", async () => {
    const files = (await readdir(TEMPLATE_DIR)).filter((f) => f.endsWith(".plist")).sort();
    expect(files).toEqual(LIVE_SERVICES.map((s) => `${s.label}.plist`).sort());
    expect([...INSTALL_ORDER].sort()).toEqual(LIVE_SERVICES.map((s) => s.label).sort());
  });

  itWithPlutil("plists: each fills in to a valid plist that starts at login, restarts, and logs where pnpm run doctor says", async () => {
    for (const service of LIVE_SERVICES) {
      const plist = await plistJson(renderPlist(await template(service.label), VALUES));
      expect(plist.Label).toBe(service.label);
      expect(plist.RunAtLoad).toBe(true);
      expect(plist.KeepAlive).toBe(true);
      expect(plist.StandardOutPath).toBe(`${VALUES.REPO_PATH}/${service.log}`);
      expect(plist.EnvironmentVariables.PATH).toBe(VALUES.PATH_VALUE);
    }
  });

  itWithPlutil("plists: the LiveKit server starts through the launcher, which decides the bind and reads the keys by name", async () => {
    const plist = await plistJson(renderPlist(await template("com.majed.assistant.livekit"), VALUES));
    expect(plist.ProgramArguments).toEqual([VALUES.PNPM_PATH, "--silent", "--filter", "@assistant/voice-live", "run", "livekit"]);
    expect(plist.EnvironmentVariables.LIVEKIT_SERVER).toBe(VALUES.LIVEKIT_SERVER_PATH);
    const scripts = JSON.parse(await readFile(join(TEMPLATE_DIR, "../package.json"), "utf8")).scripts;
    expect(scripts.livekit).toBe("tsx --env-file=../../.env.local src/livekit-launch.ts");
  });

  it("safety: no plist carries a key, a secret or LiveKit's config", async () => {
    for (const service of LIVE_SERVICES) {
      const text = await template(service.label);
      expect(text).not.toMatch(/LIVEKIT_KEYS|LIVEKIT_API_SECRET|LIVEKIT_API_KEY|LIVEKIT_CONFIG|devkey|--dev\b/);
    }
  });

  itWithPlutil("plists: the worker and page server run their package scripts from the repo, which load .env.local", async () => {
    const worker = await plistJson(renderPlist(await template("com.majed.assistant.voice-live-worker"), VALUES));
    const page = await plistJson(renderPlist(await template("com.majed.assistant.voice-live-page"), VALUES));
    expect(worker.ProgramArguments).toEqual([VALUES.PNPM_PATH, "--silent", "--filter", "@assistant/voice-live", "run", "worker"]);
    expect(page.ProgramArguments).toEqual([VALUES.PNPM_PATH, "--silent", "--filter", "@assistant/voice-live", "run", "page-server"]);
    expect(worker.WorkingDirectory).toBe(VALUES.REPO_PATH);
    const scripts = JSON.parse(await readFile(join(TEMPLATE_DIR, "../package.json"), "utf8")).scripts;
    expect(scripts.worker).toBe("tsx --env-file=../../.env.local src/worker.ts start");
    expect(scripts["page-server"]).toBe("tsx --env-file=../../.env.local src/page-server.ts");
  });

  it("plists: a path with & or < is escaped, and a placeholder left over is refused", () => {
    const out = renderPlist("<string>REPO_PATH PNPM_PATH LIVEKIT_SERVER_PATH PATH_VALUE</string>", { ...VALUES, REPO_PATH: "/a&b<c" });
    expect(out).toContain("/a&amp;b&lt;c");
    expect(() => renderPlist("<string>PATH_VALUE</string>", { ...VALUES, PATH_VALUE: "/odd/REPO_PATH" })).toThrow("placeholders left in the plist: REPO_PATH");
  });

  it("path: the tools' folders come first, then the usual ones, with no duplicates", () => {
    expect(pathValue(["/Users/m/.local/bin/pnpm", "/opt/homebrew/bin/livekit-server", "/usr/local/bin/node"])).toBe("/Users/m/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin");
  });

  it("install: boots out and bootstraps each service in order, the LiveKit server first", () => {
    const commands = installCommands(501, "/A").map((c) => c.join(" "));
    expect(commands).toEqual([
      "launchctl bootout gui/501/com.majed.assistant.livekit",
      "launchctl bootstrap gui/501 /A/com.majed.assistant.livekit.plist",
      "launchctl bootout gui/501/com.majed.assistant.voice-live-page",
      "launchctl bootstrap gui/501 /A/com.majed.assistant.voice-live-page.plist",
      "launchctl bootout gui/501/com.majed.assistant.voice-live-worker",
      "launchctl bootstrap gui/501 /A/com.majed.assistant.voice-live-worker.plist",
    ]);
  });

  it("install --dry-run: writes the filled-in plists elsewhere and never changes launchd or touches LaunchAgents", async () => {
    const out = await temp();
    const agents = join(await temp(), "LaunchAgents");
    const { run, calls } = fakeSystem();
    const lines: string[] = [];
    const result = await installServices({ env: () => undefined, mode: "dry-run", run, uid: 501, repoDir: VALUES.REPO_PATH, agentsDir: agents, outDir: out, log: (l) => lines.push(l) });
    expect(calls.some((c) => c[0] === "launchctl" && c[1] !== "print")).toBe(false);
    expect(calls.filter((c) => c[0] === "/usr/bin/plutil")).toHaveLength(3);
    expect(result.written.map((f) => f.startsWith(out))).toEqual([true, true, true]);
    await expect(readdir(agents)).rejects.toThrow();
    const worker = await readFile(join(out, "com.majed.assistant.voice-live-worker.plist"), "utf8");
    expect(worker).toContain(VALUES.PNPM_PATH);
    expect(worker).not.toMatch(/REPO_PATH|PNPM_PATH|PATH_VALUE|LIVEKIT_SERVER_PATH/);
    expect(lines.join("\n")).toContain("launchctl bootstrap gui/501");
  });

  it("install: copies the plists into LaunchAgents and runs launchctl for each", async () => {
    const agents = join(await temp(), "LaunchAgents");
    const repo = await temp();
    const { run, calls } = fakeSystem();
    await installServices({ env: () => undefined, mode: "install", run, uid: 501, repoDir: repo, agentsDir: agents, log: () => {}, sleep: noSleep });
    expect((await readdir(agents)).sort()).toEqual(LIVE_SERVICES.map((s) => `${s.label}.plist`).sort());
    expect(calls.filter((c) => c[0] === "launchctl" && c[1] === "bootstrap")).toHaveLength(3);
    // launchd does not make the log folder itself.
    await expect(readdir(join(repo, "data"))).resolves.toEqual([]);
  });

  it("install: without livekit-server it stops before writing anything and says how to get it", async () => {
    const agents = join(await temp(), "LaunchAgents");
    const { run, calls } = fakeSystem({ missing: ["livekit-server"] });
    await expect(installServices({ env: () => undefined, mode: "install", run, uid: 501, agentsDir: agents, log: () => {}, sleep: noSleep })).rejects.toThrow("brew install livekit");
    expect(calls.some((c) => c[0] === "launchctl" && c[1] !== "print")).toBe(false);
    await expect(readdir(agents)).rejects.toThrow();
  });

  it("uninstall: boots each service out and removes its plist", async () => {
    const agents = await temp();
    for (const s of LIVE_SERVICES) await writeFile(join(agents, `${s.label}.plist`), "x");
    await writeFile(join(agents, "com.majed.assistant.brain.plist"), "keep");
    const { run, calls } = fakeSystem({ loaded: Object.fromEntries(LIVE_SERVICES.map((s, i) => [s.label, 100 + i])) });
    await installServices({ env: () => undefined, mode: "uninstall", run, uid: 501, agentsDir: agents, log: () => {} });
    expect(await readdir(agents)).toEqual(["com.majed.assistant.brain.plist"]);
    expect(calls.filter((c) => c[1] === "bootout")).toHaveLength(3);
    expect(calls.some((c) => c.join(" ").includes("com.majed.assistant.brain"))).toBe(false);
  });

  it("install: a LiveKit server or page server started by hand on a service port stops the install, naming the pid", async () => {
    const agents = join(await temp(), "LaunchAgents");
    const { run, calls } = fakeSystem({ held: { 7890: 5762 } });
    await expect(installServices({ env: () => undefined, mode: "install", run, uid: 501, repoDir: await temp(), agentsDir: agents, log: () => {}, sleep: noSleep })).rejects.toThrow(
      "port 7890/TCP (the page server) is held by pid 5762 (node). Stop it first (Ctrl+C in the terminal that started it, or: kill 5762), then run this again.",
    );
    expect(calls.some((c) => c[0] === "launchctl" && c[1] !== "print")).toBe(false);
    await expect(readdir(agents)).rejects.toThrow();
  });

  it("install: a re-install over its own running services is not blocked by them or their child processes", async () => {
    const agents = join(await temp(), "LaunchAgents");
    const loaded = { "com.majed.assistant.livekit": 100, "com.majed.assistant.voice-live-page": 200, "com.majed.assistant.voice-live-worker": 300 };
    // The page server's node process (201) is a child of its pnpm job (200); the worker's (302) a grandchild.
    const { run } = fakeSystem({ loaded, held: { 7880: 100, 7882: 100, 7890: 201, 7891: 302 }, tree: "201 200\n301 300\n302 301\n1 0\n" });
    await expect(installServices({ env: () => undefined, mode: "install", run, uid: 501, repoDir: await temp(), agentsDir: agents, log: () => {}, sleep: noSleep })).resolves.toBeDefined();
  });

  it("install: on a re-install it waits for each old job to be gone before bootstrapping, so it does not fail with \"Bootstrap failed: 5\"", async () => {
    const agents = join(await temp(), "LaunchAgents");
    const loaded = { "com.majed.assistant.livekit": 100, "com.majed.assistant.voice-live-page": 200, "com.majed.assistant.voice-live-worker": 300 };
    const fake = fakeSystem({ loaded, lingers: 3 });
    let slept = 0;
    await installServices({ env: () => undefined, mode: "install", run: fake.run, uid: 501, repoDir: await temp(), agentsDir: agents, log: () => {}, sleep: async () => void (slept += 1) });
    expect([...fake.loaded.keys()].sort()).toEqual(Object.keys(loaded).sort());
    expect(slept).toBe(9);
  });

  it("install: if an old job never goes away it stops with a clear message instead of bootstrapping", async () => {
    const agents = join(await temp(), "LaunchAgents");
    const fake = fakeSystem({ loaded: { "com.majed.assistant.livekit": 100 }, lingers: 1000 });
    await expect(installServices({ env: () => undefined, mode: "install", run: fake.run, uid: 501, repoDir: await temp(), agentsDir: agents, log: () => {}, sleep: noSleep })).rejects.toThrow(
      "com.majed.assistant.livekit is still stopping after 10 seconds. Run this again in a moment.",
    );
    expect(fake.calls.some((c) => c[1] === "bootstrap")).toBe(false);
  });

  it("install: refuses a tailnet bind with LiveKit's dev key pair, before writing or loading anything", async () => {
    const agents = join(await temp(), "LaunchAgents");
    const { run, calls } = fakeSystem();
    const env = (name: string) => ({ LIVEKIT_BIND: "100.101.102.103" })[name];
    await expect(installServices({ mode: "install", env, run, uid: 501, repoDir: await temp(), agentsDir: agents, log: () => {}, sleep: noSleep })).rejects.toThrow(
      "the LiveKit server would refuse to start: LiveKit's dev key pair is public",
    );
    expect(calls.some((c) => c[0] === "launchctl" && c[1] !== "print")).toBe(false);
    await expect(readdir(agents)).rejects.toThrow();
  });

  it("install: a tailnet bind with a real key pair from the Keychain installs, and the key appears in no plist", async () => {
    const agents = join(await temp(), "LaunchAgents");
    const { run } = fakeSystem();
    const secret = "k".repeat(48);
    const env = (name: string) => ({ LIVEKIT_BIND: "100.101.102.103", LIVE_PUBLIC_URL: "wss://mac.tail1234.ts.net:7443" })[name];
    await installServices({
      mode: "install",
      env,
      secret: async (name) => ({ LIVEKIT_API_KEY: "APIreal", LIVEKIT_API_SECRET: secret })[name],
      interfaces: () => ({ utun4: [{ address: "100.101.102.103", family: "IPv4", netmask: "", mac: "", internal: false, cidr: null }] }),
      run,
      uid: 501,
      repoDir: await temp(),
      agentsDir: agents,
      log: () => {},
      sleep: noSleep,
    });
    for (const file of await readdir(agents)) expect(await readFile(join(agents, file), "utf8")).not.toMatch(new RegExp(`${secret}|APIreal`));
  });

  it("worker: one warm process, no CPU load limit, health check on 127.0.0.1 where pnpm run doctor looks", () => {
    expect(SERVER_SETTINGS).toEqual({ host: "127.0.0.1", port: WORKER_HEALTH_PORT, numIdleProcesses: 1, loadThreshold: Number.POSITIVE_INFINITY });
    expect(LIVE_SERVICES.find((s) => s.label.endsWith("worker"))?.probe).toBe(`http://127.0.0.1:${WORKER_HEALTH_PORT}/`);
  });
});
