import { initializeLogger, llm } from "@livekit/agents";
import { beforeAll, describe, expect, it } from "vitest";
import { BrainLLM } from "./adapters.js";
import type { BrainChatEvent, BrainClient } from "./brain.js";
import { TurnProgress, claudeLine, toolDoneLine, type ProgressTiming } from "./progress.js";

beforeAll(() => initializeLogger({ pretty: false, level: "silent" }));

const TIMING: ProgressTiming = { firstMs: 3_000, repeatMs: 8_000, maxMs: 30_000, tickMs: 500 };

/** A turn's progress on a hand-wound clock, recording every line it says. */
function turn(timing = TIMING) {
  let t = 0;
  const said: string[] = [];
  const at: number[] = [];
  const progress = new TurnProgress((text) => (said.push(text.trim()), at.push(t)), () => t, timing);
  const advance = (ms: number) => {
    for (let i = 0; i < ms; i += timing.tickMs) {
      t += timing.tickMs;
      progress.tick();
    }
  };
  const wait = (ms: number) => (t += ms); // the clock moves with no tick in between
  return { progress, said, at, advance, wait };
}

describe("voice progress lines", () => {
  it("progress: a quick answer gets no progress line at all", () => {
    const { progress, said, advance } = turn();
    advance(1_000);
    progress.toolDone("calendar_list_events", true, "read");
    advance(500);
    progress.answerText("You have two meetings tomorrow.");
    progress.finish();
    advance(60_000);
    expect(said).toEqual([]);
  });

  it("progress: says still on it after 3 seconds of quiet, then spaces the lines out", () => {
    const { said, advance } = turn();
    advance(2_500);
    expect(said).toEqual([]);
    advance(500);
    expect(said).toEqual(["Still on it."]);
    advance(8_000);
    expect(said).toHaveLength(2);
    advance(11_500);
    expect(said).toHaveLength(2); // the third gap is 12 seconds, not 8
    advance(500);
    expect(said).toHaveLength(3);
  });

  it("progress: a long job never talks more often than every 30 seconds", () => {
    const { at, advance } = turn();
    advance(300_000);
    const gaps = at.slice(1).map((t, i) => t - at[i]!);
    expect(Math.max(...gaps)).toBe(30_000);
    expect(gaps.slice(-3)).toEqual([30_000, 30_000, 30_000]);
  });

  it("progress: names the tool that just finished once the turn has been quiet", () => {
    const { progress, said, wait } = turn();
    wait(4_000);
    progress.toolDone("gmail_search_mail", true, "read");
    expect(said).toEqual(["Checked your mail."]);
  });

  it("progress: a tool that finishes early is named in the first quiet line", () => {
    const { progress, said, advance } = turn();
    advance(500);
    progress.toolDone("whatsapp_unread", true, "read");
    expect(said).toEqual([]);
    advance(2_500);
    expect(said).toEqual(["Checked WhatsApp. Still working on it."]);
  });

  it("progress: a failed tool is never announced", () => {
    const { progress, said, advance } = turn();
    advance(4_000);
    said.length = 0;
    progress.toolDone("gmail_search_mail", false, null);
    expect(said).toEqual([]);
  });

  it("progress: answer text resets the quiet clock", () => {
    const { progress, said, advance } = turn();
    advance(2_500);
    progress.answerText("Let me look. ");
    advance(2_500);
    expect(said).toEqual([]);
    advance(500);
    expect(said).toEqual(["Still on it."]);
  });

  it("progress: a Claude turn says so straight away", () => {
    const { progress, said } = turn();
    progress.claude("task");
    expect(said).toEqual([claudeLine("task")]);
    expect(claudeLine("task")).toMatch(/few minutes/);
    expect(claudeLine("asked")).toBe("Asking Claude, one moment.");
  });

  it("progress: nothing is said after the turn finished", () => {
    const { progress, said, advance } = turn();
    progress.finish();
    progress.claude("asked");
    progress.toolDone("web_search", true, "read");
    advance(60_000);
    expect(said).toEqual([]);
  });

  it("progress: a line never runs into the model's half-finished sentence", () => {
    let t = 0;
    const raw: string[] = [];
    const progress = new TurnProgress((text) => raw.push(text), () => t, TIMING);
    progress.answerText("Let me check your calendar");
    t = 3_000;
    progress.tick();
    expect(raw).toEqual([". Still on it. "]);
  });

  it("progress: maps every tool family to its line, and drafts to the approval line", () => {
    expect(toolDoneLine("calendar_find_free_slots", "read")).toBe("Checked your calendar.");
    expect(toolDoneLine("mail_read_inbox", "read")).toBe("Checked your mail.");
    expect(toolDoneLine("memory_search_notes", "read")).toBe("Searched your notes.");
    expect(toolDoneLine("kaguos_sprints", "read")).toBe("Checked Kagu OS.");
    expect(toolDoneLine("list_prs", "read")).toBe("Checked GitHub.");
    expect(toolDoneLine("web_fetch", "read")).toBe("Searched the web.");
    expect(toolDoneLine("code_task_status", "read")).toBe("Checked on the code task.");
    expect(toolDoneLine("create_reminder", "read")).toBe("That step is done.");
    expect(toolDoneLine("gmail_draft_reply", "draft")).toBe("Drafted that, it's waiting for your approval.");
  });
});

const CONVERSATION = "11111111-1111-4111-8111-111111111111";
const TURN = "22222222-2222-4222-8222-222222222222";
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A brain that plays scripted events with real pauses between them. */
function slowBrain(script: Array<BrainChatEvent | number>): BrainClient {
  return {
    async transcribe() {
      return { text: "x", language: "en" };
    },
    async spoken() {},
    async *chat() {
      for (const step of script) {
        if (typeof step === "number") await sleep(step);
        else yield step;
      }
    },
  };
}

async function speech(model: BrainLLM) {
  const ctx = llm.ChatContext.empty();
  ctx.addMessage({ role: "user", content: "what's in my mail" });
  let text = "";
  for await (const chunk of model.chat({ chatCtx: ctx })) text += chunk.delta?.content ?? "";
  return text;
}

describe("voice progress in the live stream", () => {
  // A long repeat gap, so exactly one "still" line comes before the tool finishes, however busy the machine is.
  const fast: ProgressTiming = { firstMs: 40, repeatMs: 5_000, maxMs: 5_000, tickMs: 10 };

  it("progress stream: a slow tool turn speaks progress, then the full answer", async () => {
    const brain = slowBrain([
      { type: "turn.started", turnId: TURN, conversationId: CONVERSATION },
      200,
      { type: "tool.call", tool: "gmail_search_mail", ok: true, kind: "read" },
      60,
      { type: "text.delta", text: "You have three unread threads." },
      { type: "turn.finished", conversationId: CONVERSATION, answer: "You have three unread threads." },
    ]);
    const model = new BrainLLM(brain, { progress: fast });
    const text = await speech(model);
    expect(text).toContain("Still on it.");
    expect(text).toContain("Checked your mail.");
    expect(text.trim().endsWith("You have three unread threads.")).toBe(true);
    // Progress lines are not part of the answer the brain is told was spoken.
    expect(model.recentTurns.at(-1)?.text).toBe("You have three unread threads.");
  });

  it("progress stream: an answer that only arrives at the end is still read after the progress lines", async () => {
    const brain = slowBrain([
      { type: "turn.started", turnId: TURN, conversationId: CONVERSATION, model: "claude", reason: "asked" },
      60,
      { type: "turn.finished", conversationId: CONVERSATION, answer: "Claude says the build passed." },
    ]);
    const text = await speech(new BrainLLM(brain, { progress: fast }));
    expect(text.indexOf("Asking Claude, one moment.")).toBeGreaterThanOrEqual(0);
    expect(text.trim().endsWith("Claude says the build passed.")).toBe(true);
  });

  it("progress stream: progress can be turned off", async () => {
    const brain = slowBrain([
      { type: "turn.started", turnId: TURN, conversationId: CONVERSATION },
      80,
      { type: "turn.finished", conversationId: CONVERSATION, answer: "Done." },
    ]);
    expect((await speech(new BrainLLM(brain, { progress: false }))).trim()).toBe("Done.");
  });
});
