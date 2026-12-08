import { execFile } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { REPO_DIR } from "./install-services.js";
import { REFUSED_EXIT, livekitConfig, prepareLaunch } from "./livekit-launch.js";

const REAL = { LIVEKIT_API_KEY: "APIabc123", LIVEKIT_API_SECRET: "s".repeat(48) };
const DEV = { LIVEKIT_API_KEY: "devkey", LIVEKIT_API_SECRET: "secret" };
const TAILSCALE = () => ({ lo0: [{ address: "127.0.0.1", family: "IPv4" as const }], utun4: [{ address: "100.101.102.103", family: "IPv4" as const }] });

const launch = (env: Record<string, string>, interfaces = TAILSCALE) =>
  prepareLaunch({ env: (name) => env[name], secret: async () => undefined, interfaces });

describe("LiveKit launcher", () => {
  it("launcher: by default the server listens on 127.0.0.1 only, and the dev key pair is fine there", async () => {
    const out = await launch({});
    expect(out).toMatchObject({ ok: true, keys: "devkey: secret" });
    if (!out.ok) throw new Error(out.problem);
    expect(out.config).toBe(livekitConfig("127.0.0.1", undefined));
    expect(out.config).toMatch(/bind_addresses:\n  - 127\.0\.0\.1\nrtc:/);
    expect(out.config).toContain("tcp_port: 0");
    expect(out.config).not.toMatch(/100\.|0\.0\.0\.0|keys/);
  });

  it("launcher: a tailnet bind adds only that address and its interface, and keeps 127.0.0.1", async () => {
    const out = await launch({ LIVEKIT_BIND: "100.101.102.103", ...REAL });
    if (!out.ok) throw new Error(out.problem);
    expect(out.config).toContain("bind_addresses:\n  - 127.0.0.1\n  - 100.101.102.103\n");
    expect(out.config).toContain("includes:\n      - lo0\n      - utun4\n");
    expect(out.config).toContain("node_ip: 100.101.102.103");
    expect(out.config).not.toContain(REAL.LIVEKIT_API_SECRET);
    expect(out.keys).toBe(`${REAL.LIVEKIT_API_KEY}: ${REAL.LIVEKIT_API_SECRET}`);
  });

  it("safety: with a tailnet bind and the dev key pair, the server is refused and the reason says why", async () => {
    expect(await launch({ LIVEKIT_BIND: "100.101.102.103", ...DEV })).toEqual({ ok: false, problem: expect.stringMatching(/dev key pair is public/) });
    expect(await launch({ LIVEKIT_BIND: "100.101.102.103" })).toMatchObject({ ok: false });
  });

  it("safety: 0.0.0.0, a Wi-Fi address, or a tailnet address no interface has is refused", async () => {
    expect(await launch({ LIVEKIT_BIND: "0.0.0.0", ...REAL })).toMatchObject({ ok: false });
    expect(await launch({ LIVEKIT_BIND: "192.168.1.20", ...REAL })).toMatchObject({ ok: false });
    expect(await launch({ LIVEKIT_BIND: "100.101.102.103", ...REAL }, () => ({ lo0: [{ address: "127.0.0.1", family: "IPv4" as const }], utun4: [] }))).toEqual({
      ok: false,
      problem: expect.stringMatching(/Tailscale is off/),
    });
  });

  it("safety: run for real with a tailnet bind and the dev key, it exits refusing and never starts livekit-server", async () => {
    const dir = await mkdtemp(join(tmpdir(), "livekit-launch-test-"));
    try {
      const marker = join(dir, "started");
      const fakeServer = join(dir, "livekit-server");
      await writeFile(fakeServer, `#!/bin/sh\ntouch "${marker}"\n`);
      await chmod(fakeServer, 0o755);
      const script = fileURLToPath(new URL("./livekit-launch.ts", import.meta.url));
      const result = await new Promise<{ code: number | null; stderr: string }>((resolve) => {
        execFile(join(REPO_DIR, "node_modules/.bin/tsx"), [script], { env: { PATH: process.env["PATH"] ?? "", LIVEKIT_SERVER: fakeServer, LIVEKIT_BIND: "100.101.102.103", ...DEV }, timeout: 30_000 }, (error, _stdout, stderr) =>
          resolve({ code: error ? Number((error as { code?: number }).code) : 0, stderr }),
        );
      });
      expect(result.code).toBe(REFUSED_EXIT);
      expect(result.stderr).toMatch(/livekit: refusing to start: LiveKit's dev key pair is public/);
      await expect(readFile(marker)).rejects.toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
