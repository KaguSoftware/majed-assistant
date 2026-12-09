import { fakeHost } from "@assistant/mcp-server/testing";
import { describe, expect, it } from "vitest";
import { askBrain } from "./ask.js";
import { loadSummaryConfig, localParts } from "./config.js";
import { createSummaryRoute, createToolPackage } from "./index.js";
import { buildPrompt } from "./prompt.js";
import { kaguosNotifier } from "./push.js";
import { runSummary, type RunDeps } from "./run.js";

const at = (iso: string) => () => new Date(iso);
function deps(over: Partial<RunDeps> & { lastDay?: string } = {}) {
  const sent: Array<[string, string]> = [];
  const marked: string[] = [];
  const asked: string[] = [];
  const d: RunDeps = {
    config: { time: "07:30", latest: "11:00", brainUrl: "http://127.0.0.1:8787", token: "t".repeat(32) },
    now: at("2026-12-07T05:00:00Z"), // 08:00 Istanbul
    state: { lastDay: () => over.lastDay, markSent: (day) => void marked.push(day) },
    ask: async (prompt) => (asked.push(prompt), { ok: true, answer: "Calendar: Gym 17:00. Mail: Parsa wants a review." }),
    notifier: { notify: async (title, body) => void sent.push([title, body]) },
    teamsSignedIn: async () => false,
    log: () => {},
    ...over,
  };
  return { d, sent, marked, asked };
}

describe("morning summary: when it arrives", () => {
  it("morning summary: sends once the set time has passed and records the day", async () => {
    const { d, sent, marked } = deps();
    expect((await runSummary(d)).status).toBe("sent");
    expect(sent).toHaveLength(1);
    expect(marked).toEqual(["2026-12-07"]);
  });
  it("morning summary: does nothing before the set time", async () => {
    const { d, sent } = deps({ now: at("2026-12-07T03:00:00Z") }); // 06:00
    expect((await runSummary(d)).status).toBe("not_due");
    expect(sent).toHaveLength(0);
  });
  it("morning summary: sends only once a day", async () => {
    const { d, sent } = deps({ lastDay: "2026-12-07" });
    expect((await runSummary(d)).status).toBe("already_sent");
    expect(sent).toHaveLength(0);
  });
  it("morning summary: a Mac that wakes after the latest time skips today instead of sending a stale summary", async () => {
    const { d, sent } = deps({ now: at("2026-12-07T10:00:00Z") }); // 13:00
    expect((await runSummary(d)).status).toBe("too_late");
    expect(sent).toHaveLength(0);
  });
  it("morning summary: a Mac that wakes at 09:00 still gets it", async () => {
    const { d } = deps({ now: at("2026-12-07T06:00:00Z") });
    expect((await runSummary(d)).status).toBe("sent");
  });
  it("morning summary: force sends outside the window", async () => {
    const { d } = deps({ now: at("2026-12-07T10:00:00Z") });
    expect((await runSummary(d, { force: true })).status).toBe("sent");
  });
  it("morning summary: the day is taken in Istanbul time, not UTC", () => {
    expect(localParts(new Date("2026-12-06T21:30:00Z"))).toEqual({ day: "2026-12-07", minutes: 30 });
  });
});

describe("morning summary: failures", () => {
  it("morning summary: an unfinished answer is not marked as sent, so the next tick tries again", async () => {
    const { d, marked, sent } = deps({ ask: async () => ({ ok: false, answer: "" }) });
    expect((await runSummary(d)).status).toBe("failed");
    expect(marked).toEqual([]);
    expect(sent).toHaveLength(0);
  });
  it("morning summary: a brain that throws is a failed run, not a crash", async () => {
    const { d, marked } = deps({ ask: async () => { throw new Error("connect ECONNREFUSED"); } });
    expect((await runSummary(d)).status).toBe("failed");
    expect(marked).toEqual([]);
  });
  it("morning summary: a failed push still counts as arrived, since the summary is in the assistant", async () => {
    const { d, marked } = deps({ notifier: { notify: async () => { throw new Error("no device has registered"); } } });
    expect((await runSummary(d)).status).toBe("sent_without_push");
    expect(marked).toEqual(["2026-12-07"]);
  });
});

describe("morning summary: what it asks and what leaves the Mac", () => {
  it("morning summary: leaves Teams out completely while there is no sign-in, with no error or failure line", async () => {
    const { d, asked } = deps();
    await runSummary(d);
    expect(asked[0]).not.toMatch(/teams/i);
  });
  it("morning summary: picks Teams up by itself once a sign-in exists", async () => {
    const { d, asked } = deps({ teamsSignedIn: async () => true });
    await runSummary(d);
    expect(asked[0]).toMatch(/Teams posts from professors/);
  });
  it("morning summary: the prompt covers events, mail, client items, pull requests and WhatsApp, and forbids writes", () => {
    const p = buildPrompt({ teamsSignedIn: false }, "Monday 7 December 2026");
    for (const word of ["calendar", "mail", "Kagu OS", "pull requests", "WhatsApp", "Do not draft, send or change"]) expect(p).toContain(word);
  });
  it("morning summary: the push carries a fixed line and never any of the summary text", async () => {
    const { d, sent } = deps({ ask: async () => ({ ok: true, answer: "SECRET-MAIL-TEXT from Parsa about the invoice" }) });
    await runSummary(d);
    expect(JSON.stringify(sent)).not.toContain("SECRET-MAIL-TEXT");
    expect(sent[0]).toEqual(["Good morning", "Your morning summary is ready in the assistant."]);
  });
  it("morning summary: the push goes to Majed's own devices through his Kagu OS session and sends nothing else", async () => {
    const calls: Array<{ url: string; body?: string | undefined; auth?: string | undefined }> = [];
    const host = fakeHost({
      envVars: { KAGUOS_SUPABASE_URL: "https://k.example.supabase.co", KAGUOS_SUPABASE_ANON_KEY: "anon", ASSISTANT_OWNER_USER_ID: "u1" },
      kaguos: { accessToken: async () => "majed-token" },
      fetch: async (input, init) => {
        const url = String(input);
        calls.push({ url, body: init?.body as string | undefined, auth: (init?.headers as Record<string, string> | undefined)?.["Authorization"] });
        if (url.includes("push_tokens")) return Response.json([{ token: "ExponentPushToken[abc]", user_id: "u1" }]);
        return Response.json({ data: [{ status: "ok" }] });
      },
    });
    await kaguosNotifier(host)!.notify("Good morning", "Your morning summary is ready in the assistant.");
    expect(calls[0]!.auth).toBe("Bearer majed-token");
    expect(calls[1]!.url).toContain("exp.host");
    expect(calls[1]!.body).not.toMatch(/service_role/);
  });
});

describe("morning summary: push recipient", () => {
  it("morning summary: the push never goes to another admin's device when Majed has none registered", async () => {
    const urls: string[] = [];
    const host = fakeHost({
      envVars: { KAGUOS_SUPABASE_URL: "https://k.example.supabase.co", KAGUOS_SUPABASE_ANON_KEY: "anon", ASSISTANT_OWNER_USER_ID: "u1" },
      kaguos: { accessToken: async () => "majed-token" },
      fetch: async (input) => {
        urls.push(String(input));
        if (String(input).includes("push_tokens")) return Response.json([{ token: "ExponentPushToken[parsaPhone]", user_id: "parsa" }]);
        return Response.json({ data: [{ status: "ok" }] });
      },
    });
    await expect(kaguosNotifier(host)!.notify("Good morning", "ready")).rejects.toThrow();
    expect(urls[0]).toContain("user_id=eq.u1");
    expect(urls.some((u) => u.includes("exp.host"))).toBe(false);
  });
});

describe("morning summary: the route and the setting", () => {
  it("morning summary: the route is Majed's only", async () => {
    const { d } = deps();
    const route = createSummaryRoute(d);
    const response = await route.handle(new Request("http://x/v1/morning-summary/run", { method: "POST", body: "{}" }), { userId: "o", role: "admin" });
    expect(response.status).toBe(403);
  });
  it("morning summary: the route answers with a status and no summary text", async () => {
    const { d } = deps();
    const route = createSummaryRoute(d);
    const response = await route.handle(new Request("http://x", { method: "POST", body: "{}" }), { userId: "o", role: "owner" });
    const body = await response.json();
    expect(body).toEqual({ status: "sent" });
  });
  it("morning summary: MORNING_SUMMARY_TIME is the one setting, with a safe default for a bad value", () => {
    expect(loadSummaryConfig(fakeHost({ envVars: { MORNING_SUMMARY_TIME: "06:45" } })).time).toBe("06:45");
    expect(loadSummaryConfig(fakeHost({ envVars: { MORNING_SUMMARY_TIME: "breakfast" } })).time).toBe("07:30");
    expect(loadSummaryConfig(fakeHost()).time).toBe("07:30");
  });
  it("morning summary: the package mounts under its own path with no tools for Qwen", async () => {
    const pkg = await createToolPackage(fakeHost({ envVars: { BRAIN_LOCAL_TOKEN: "t".repeat(32) } }));
    expect(pkg.tools).toHaveLength(0);
    expect(pkg.routes?.[0]?.path).toBe("/v1/morning-summary/run");
  });
  it("morning summary: the brain's own 'couldn't put an answer together' fallback is not a summary, so the day is not marked sent", async () => {
    const stream =
      `event: turn.finished\ndata: {"type":"turn.finished","answer":"I couldn't put an answer together. Try again, or start your message with \\"ask Claude\\".","stopReason":"answered"}\n\n`;
    const ask = askBrain({ url: "http://127.0.0.1:8787", token: "tok", fetch: async () => new Response(stream) });
    expect((await ask("prompt")).ok).toBe(false);
  });
  it("morning summary: asking the brain reads the streamed answer and sends the local token with thinking off", async () => {
    let seen: { auth?: string | undefined; body?: string | undefined } = {};
    const stream =
      `event: turn.started\ndata: {"type":"turn.started"}\n\n` +
      `event: turn.finished\ndata: {"type":"turn.finished","answer":"Nothing today.","stopReason":"answered"}\n\n`;
    const ask = askBrain({
      url: "http://127.0.0.1:8787",
      token: "tok",
      fetch: async (_url, init) => {
        seen = { auth: (init?.headers as Record<string, string>)["authorization"], body: init?.body as string };
        return new Response(stream);
      },
    });
    expect(await ask("hi")).toEqual({ ok: true, answer: "Nothing today." });
    expect(seen.auth).toBe("Bearer tok");
    expect(JSON.parse(seen.body!).think).toBe(false);
  });
});
