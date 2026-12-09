import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createHost, type Secrets } from "./host.js";
import { loadToolPackages } from "./tool-packages.js";
import { ADMIN_TOKEN, OWNER_TOKEN, testBrain } from "./testing/fakes.js";

const noSecrets: Secrets = { get: async () => undefined, set: async () => {}, delete: async () => {} };

async function loadedPackages() {
  const host = createHost({
    env: { BRAIN_LOCAL_TOKEN: "throwaway-token" },
    dataDir: mkdtempSync(join(tmpdir(), "tool-packages-test-")),
    supabase: undefined,
    secrets: noSecrets,
  });
  return loadToolPackages(host, { dummy: false });
}

describe("tool packages: every lane's package is loaded by the brain", () => {
  it("tool packages: the morning-summary package is loaded", async () => {
    expect((await loadedPackages()).map((p) => p.name)).toContain("morning-summary");
  });

  it("tool packages: the morning summary route answers the owner and is closed to other admins, never 404", async () => {
    // force + no brain to ask: the run fails cleanly with a 200 status body; it must not be a 404.
    const t = testBrain({ packages: await loadedPackages() });
    const post = (token: string) =>
      t.api.request("/v1/morning-summary/run", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({}),
      });
    expect((await post(ADMIN_TOKEN)).status).toBe(403);
    const owner = await post(OWNER_TOKEN);
    expect(owner.status).toBe(200);
    expect(await owner.json()).toMatchObject({ status: expect.stringMatching(/^(not_due|too_late|already_sent|failed)$/) });
  });
});
