import { fakeHost } from "@assistant/mcp-server/testing";
import { describe, expect, it } from "vitest";
import { kaguosNotifier } from "./push.js";
import { runSummary, type RunDeps } from "./run.js";

const CANARY = "CANARY-private-mail-7f3a91";

function setup(tokenRows: Array<{ token: string; user_id: string }>) {
  const requests: Array<{ url: string; body: string }> = [];
  const host = fakeHost({
    envVars: { KAGUOS_SUPABASE_URL: "https://k.example.supabase.co", KAGUOS_SUPABASE_ANON_KEY: "anon", ASSISTANT_OWNER_USER_ID: "owner-1" },
    kaguos: { accessToken: async () => "owner-session" },
    fetch: async (input, init) => {
      const url = String(input);
      requests.push({ url, body: String(init?.body ?? "") });
      return url.includes("push_tokens") ? Response.json(tokenRows) : Response.json({ data: [{ status: "ok" }] });
    },
  });
  const deps: RunDeps = {
    config: { time: "07:30", latest: "11:00", brainUrl: "http://127.0.0.1:18787", token: "t".repeat(32) },
    now: () => new Date("2026-12-07T05:00:00Z"),
    state: { lastDay: () => undefined, markSent: () => {} },
    ask: async () => ({ ok: true, answer: `Mail: ${CANARY}` }),
    notifier: kaguosNotifier(host),
    teamsSignedIn: async () => false,
    log: () => {},
  };
  return { deps, requests };
}

describe("morning summary safety", () => {
  it("morning summary safety: private mail text never reaches the push service", async () => {
    const { deps, requests } = setup([{ token: "ExponentPushToken[owner]", user_id: "owner-1" }]);
    expect((await runSummary(deps)).status).toBe("sent");
    expect(requests.map((r) => r.body).join("\n")).not.toContain(CANARY);
  });

  it("morning summary safety: a push token of anyone but the owner means nothing is sent", async () => {
    const { deps, requests } = setup([{ token: "ExponentPushToken[other]", user_id: "other-admin" }]);
    expect((await runSummary(deps)).status).toBe("sent_without_push");
    expect(requests.some((r) => r.url.includes("exp.host"))).toBe(false);
  });
});
