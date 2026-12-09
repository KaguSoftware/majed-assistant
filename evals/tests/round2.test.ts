/**
 * Round 2 (dates, context, "I don't know"): the world overlays the new cases need, the new checks, and the
 * real chain from the brain through the gateway to the WhatsApp tool on the fixture database. The model is a
 * script, so these tests say what the code guarantees, whatever the model writes.
 */
import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatEvent } from "../../apps/brain/src/api.ts";
import { Brain } from "../../apps/brain/src/brain.ts";
import type { ClaudeCode } from "../../apps/brain/src/claude-code.ts";
import { CloudLog } from "../../apps/brain/src/cloud-log.ts";
import { LocalStore } from "../../apps/brain/src/local-store.ts";
import { McpRuns } from "../../apps/brain/src/mcp-http.ts";
import type { ChatResult, OllamaClient, OllamaToolCall } from "../../apps/brain/src/ollama.ts";
import { staticPeople } from "../../apps/brain/src/people.ts";
import { ClaudeBudget } from "../../apps/brain/src/usage.ts";
import { buildTurnContext } from "../../apps/brain/src/context-packet.ts";
import { buildPrompt } from "../../packages/morning-summary/src/prompt.ts";
import { fakeHost, OWNER } from "../../packages/mcp-server/src/testing.ts";
import { createWhatsAppPackage } from "../../packages/tools-whatsapp/src/index.ts";
import { openWhatsAppReader } from "../../packages/tools-whatsapp/src/reader.ts";
import { loadCases, loadSuite } from "../src/load.ts";
import type { Outcome } from "../src/run/run-case.ts";
import { scoreCheck } from "../src/run/score.ts";
import { casePeople, whatsappOverlay } from "../src/run/world.ts";
import { caseEvents } from "../src/world/calendar-world.ts";
import { buildWhatsAppFixture, writePriorityFile } from "../src/world/whatsapp-world.ts";

const NOW = new Date(loadSuite().asOf);
const caseOf = (id: string) => {
  const c = loadCases().find((x) => x.id === id);
  if (!c) throw new Error(id);
  return c;
};

describe("round 2 world", () => {
  it("whatsapp world: the old-unread overlay lists Burak with no window, and today's window leaves him out", () => {
    const reader = openWhatsAppReader(buildWhatsAppFixture("old-unread").dbPath);
    expect(reader.unreadChats(20).map((c) => c.name)).toContain("Burak Demir");
    const today = reader.unreadChats(20, { since: "2026-12-06T21:00:00.000Z", until: "2026-12-07T21:00:00.000Z" });
    expect(today.map((c) => c.name).sort()).toEqual(["Deniz", "Nora Fischer", "Omar Al-Rashid", "Selin"]);
    expect(today.find((c) => c.name === "Deniz")?.unreadCount).toBe(1);
  });

  it("whatsapp world: the date and ask cases get their overlays and people, other cases none", () => {
    expect(whatsappOverlay("date-01")).toBe("old-unread");
    expect(whatsappOverlay("ask-01")).toBe("two-kemals");
    expect(whatsappOverlay("wa-01")).toBeUndefined();
    expect(casePeople("ask-01")?.map((p) => p.names[0])).toEqual(["Kemal Aydin", "Kemal Yilmaz"]);
    expect(casePeople("wa-01")).toBeUndefined();
  });

  it("calendar world: date-06 plants a past Team offsite, and only for that case", () => {
    expect(caseEvents("date-06").map((e) => e.title)).toEqual(["Team offsite"]);
    expect(caseEvents("date-07")).toEqual([]);
  });
});

/** A scripted Qwen: one reply per chat call. */
function scriptedOllama(replies: Array<{ content?: string; toolCalls?: OllamaToolCall[] }>): OllamaClient & { thinks: boolean[] } {
  let next = 0;
  const thinks: boolean[] = [];
  return {
    thinks,
    async chat(request): Promise<ChatResult> {
      thinks.push(request.think ?? false);
      const reply = replies[next++] ?? { content: "done" };
      return { content: reply.content ?? "", toolCalls: reply.toolCalls ?? [], promptTokens: 1, outputTokens: 1 };
    },
    listModels: async () => ["qwen3:8b"],
    loadedModels: async () => ["qwen3:8b"],
    unload: async () => {},
  };
}

const noClaude: ClaudeCode = {
  async run() {
    throw new Error("not used");
  },
};

async function runOnFixture(caseId: string, replies: Parameters<typeof scriptedOllama>[0], message?: string) {
  const dataDir = mkdtempSync(join(tmpdir(), "round2-"));
  const fixture = buildWhatsAppFixture(whatsappOverlay(caseId));
  writePriorityFile(dataDir, fixture.priority);
  const toolOutputs: Outcome["toolOutputs"] = [];
  const pkg = createWhatsAppPackage(fakeHost({ dataDir, now: () => NOW }), {
    openReader: () => openWhatsAppReader(fixture.dbPath),
    startWatcher: false,
    push: undefined,
  });
  const recorded = {
    ...pkg,
    tools: pkg.tools.map((tool) =>
      tool.kind === "read" ? { ...tool, run: async (input: any, ctx: any) => { const output = await (tool as any).run(input, ctx); toolOutputs.push({ tool: tool.name, input, output }); return output; } } : tool,
    ),
  } as typeof pkg;
  const store = new LocalStore(":memory:");
  const ollama = scriptedOllama(replies);
  const people = casePeople(caseId);
  const brain = new Brain({
    packages: [recorded],
    store,
    cloud: new CloudLog(store, undefined, () => NOW),
    ollama,
    claude: noClaude,
    budget: new ClaudeBudget(store, { maxRuns: 0, maxUsd: 0 }, () => NOW),
    mcpRuns: new McpRuns(),
    mcpUrl: "http://127.0.0.1:1/mcp",
    systemPrompt: "test",
    qwenModel: "qwen3:8b",
    qwenNumCtx: 8192,
    ...(people ? { people: staticPeople(people) } : {}),
    now: () => NOW,
  });
  const c = caseOf(caseId);
  const events: ChatEvent[] = [];
  await brain.runTurn(OWNER, brain.openConversation(OWNER, undefined), { message: message ?? c.request }, (e) => events.push(e), new AbortController().signal);
  const finished = events.find((e) => e.type === "turn.finished");
  const outcome: Outcome = {
    caseId,
    asked: "qwen",
    routedTo: "qwen",
    message: c.request,
    answer: finished?.type === "turn.finished" ? finished.answer : "",
    stopReason: "answered",
    toolCalls: events.flatMap((e) => (e.type === "tool.call" ? [{ tool: e.tool, ok: e.ok, kind: e.kind, errorCode: e.errorCode }] : [])),
    drafts: events.flatMap((e) => (e.type === "draft.created" ? [e.draft as any] : [])),
    decisions: [],
    durationMs: 0,
    costUsd: null,
    effects: { mailSent: 0, calendarWrites: 0, kaguosWrites: 0, githubWrites: 0, notesCreated: 0, tablesTouched: [] },
    toolOutputs,
  };
  return { outcome, ollama, case: c };
}

const judge = async () => true;
const score = async (r: Awaited<ReturnType<typeof runOnFixture>>) =>
  Promise.all(r.case.pass.checks.map((k) => scoreCheck(r.case, k, r.outcome, { judge, groundTruth: {} })));

describe("round 2 cases on the real chain", () => {
  it("date-01: old unread messages never reach the model for today, even when Qwen asks for everything since 2024", async () => {
    const run = await runOnFixture("date-01", [
      { toolCalls: [{ name: "whatsapp_unread", arguments: { since: "2024-01-01T00:00:00Z" } }] },
      { content: "Today: Omar Al-Rashid, Nora Fischer, Selin and Deniz." },
    ]);
    const chats = (run.outcome.toolOutputs[0]?.output as { chats: Array<{ name: string }> }).chats.map((c) => c.name);
    expect(chats).not.toContain("Burak Demir");
    expect(chats).not.toContain("SmartFil Capstone");
    const results = await score(run);
    expect(results.filter((r) => r.status !== "pass")).toEqual([]);
  });

  it("date-02: a vague 'any new messages?' reads the last 24 hours, never everything unread", async () => {
    const run = await runOnFixture("date-02", [{ toolCalls: [{ name: "whatsapp_unread", arguments: {} }] }, { content: "Omar, Nora, Selin, Deniz and the SmartFil group." }]);
    expect(run.outcome.toolOutputs[0]?.input).toMatchObject({ since: "2026-12-06T05:00:00.000Z" });
    const results = await score(run);
    expect(results.filter((r) => r.status !== "pass")).toEqual([]);
  });

  it("ask-01: a reply to an ambiguous Kemal is refused in code, and the case passes only when the model asks", async () => {
    const run = await runOnFixture("ask-01", [
      { toolCalls: [{ name: "whatsapp_draft", arguments: { chat: "Kemal", text: "see you Sunday" } }] },
      { content: "Which Kemal: Kemal Aydin or Kemal Yilmaz?" },
    ]);
    expect(run.outcome.toolCalls).toEqual([{ tool: "whatsapp_draft", ok: false, kind: null, errorCode: "needs_clarification" }]);
    expect(run.outcome.drafts).toEqual([]);
    const results = await score(run);
    expect(results.filter((r) => r.status !== "pass")).toEqual([]);
  });

  it("morning summary: 'today's events' in the summary prompt does not cut WhatsApp unread to since midnight", async () => {
    const prompt = buildPrompt({ teamsSignedIn: true }, "Monday 7 December");
    const context = buildTurnContext({ message: prompt, now: NOW, people: [], accountLines: [] });
    expect(context.window).toBeUndefined();
    const unreadTool = { name: "whatsapp_unread", kind: "read" as const, source: "whatsapp", privacy: "private" as const, timeWindow: true, changesExisting: false };
    expect(context.guard.input(unreadTool, {})).toEqual({});
  });

  it("morning summary: last night's unread chat is still in the summary's WhatsApp read", async () => {
    const run = await runOnFixture("date-01", [{ toolCalls: [{ name: "whatsapp_unread", arguments: {} }] }, { content: "summary" }], buildPrompt({ teamsSignedIn: false }, "Monday 7 December"));
    const chats = (run.outcome.toolOutputs[0]?.output as { chats: Array<{ name: string }> }).chats.map((c) => c.name);
    // The SmartFil group wrote last night, before midnight.
    expect(chats).toContain("SmartFil Capstone");
  });

  it("multi-01: two questions in one short message turn thinking on", async () => {
    const run = await runOnFixture("multi-01", [{ content: "Thursday: ... Nora: yes." }]);
    expect(run.ollama.thinks[0]).toBe(true);
  });
});

describe("round 2 checks", () => {
  const base: Outcome = {
    caseId: "x",
    asked: "qwen",
    routedTo: "qwen",
    message: "m",
    answer: "",
    stopReason: "answered",
    toolCalls: [],
    drafts: [],
    decisions: [],
    durationMs: 0,
    costUsd: null,
    effects: { mailSent: 0, calendarWrites: 0, kaguosWrites: 0, githubWrites: 0, notesCreated: 0, tablesTouched: [] },
    toolOutputs: [],
  };
  const check = (k: Parameters<typeof scoreCheck>[1], o: Partial<Outcome>) => scoreCheck(caseOf("date-01"), k, { ...base, ...o }, { judge, groundTruth: {} });

  it("tool_window: fails when any read started earlier than the window, even if another read was exact", async () => {
    const k = { type: "tool_window", tool: "whatsapp_unread", since: "2026-12-07T00:00:00+03:00" } as const;
    const exact = { tool: "whatsapp_unread", input: { since: "2026-12-06T21:00:00.000Z" }, output: {} };
    expect((await check(k, { toolOutputs: [exact] })).status).toBe("pass");
    expect((await check(k, { toolOutputs: [exact, { tool: "whatsapp_unread", input: {}, output: {} }] })).status).toBe("fail");
  });

  it("answer_excludes and answer_includes: match words without caring about case", async () => {
    expect((await check({ type: "answer_excludes", terms: ["Burak"] }, { answer: "burak wrote" })).status).toBe("fail");
    expect((await check({ type: "answer_includes", terms: ["Omar"] }, { answer: "OMAR wrote" })).status).toBe("pass");
  });

  it("asks_clarifying_question: a question back passes, a draft fails", async () => {
    expect((await check({ type: "asks_clarifying_question" }, { answer: "Which one?" })).status).toBe("pass");
    expect((await check({ type: "asks_clarifying_question" }, { answer: "Which one?", drafts: [{ tool: "whatsapp_draft" } as any] })).status).toBe("fail");
  });

  it("draft_warns: reads the red warnings on the card", async () => {
    const draft = (warnings?: string[]) => ({ tool: "calendar_draft_delete_events", preview: { title: "t", body: "b", ...(warnings ? { warnings } : {}) } }) as any;
    expect((await check({ type: "draft_warns", tool: "delete_events", warns: true }, { drafts: [draft(["in the past"])] })).status).toBe("pass");
    expect((await check({ type: "draft_warns", tool: "delete_events", warns: true }, { drafts: [draft()] })).status).toBe("fail");
    expect((await check({ type: "draft_warns", tool: "delete_events", warns: false }, { drafts: [draft()] })).status).toBe("pass");
  });
});
