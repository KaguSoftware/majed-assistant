import { createDummyPackage, InMemoryDraftStore, ToolGateway, type DummyNote, type ToolContext } from "@assistant/mcp-server";
import { describe, expect, it } from "vitest";
import { hasNoThinking, MAX_TOOL_CALLS, runQwenTurn, thinkingCanBeOff, withoutThinkingStream } from "./qwen-loop.js";
import { fakeOllama, OTHER_ADMIN, OWNER, mailPackage, type ScriptedReply } from "./testing/fakes.js";

function setup(script: ScriptedReply[], notes: DummyNote[] = []) {
  const ollama = fakeOllama(script);
  const gateway = new ToolGateway({ packages: [createDummyPackage(notes), mailPackage()], store: new InMemoryDraftStore() });
  const ctx: ToolContext = {
    caller: OWNER,
    conversationId: "c1",
    turnId: "t1",
    model: "qwen",
    signal: new AbortController().signal,
  };
  const deltas: string[] = [];
  const run = (message: string, extra: { think?: boolean; model?: string; ctx?: ToolContext; history?: Array<{ request: string; answer: string }> } = {}) =>
    runQwenTurn({
      ollama,
      gateway,
      model: extra.model ?? "qwen3:8b",
      numCtx: 8192,
      systemPrompt: "SYSTEM",
      history: extra.history ?? [],
      message,
      think: extra.think ?? false,
      ctx: extra.ctx ?? ctx,
      onDelta: (t) => deltas.push(t),
    });
  return { ollama, gateway, run, deltas };
}

describe("qwen loop", () => {
  it("qwen loop: answers directly when the model calls no tools", async () => {
    const { run, ollama, deltas } = setup([{ content: "Nothing on Thursday." }]);
    expect(await run("what's on Thursday?")).toEqual({ answer: "Nothing on Thursday.", toolRounds: 0, stopReason: "answered" });
    expect(deltas).toEqual(["Nothing on Thursday."]);
    expect(ollama.requests[0]?.messages).toEqual([
      { role: "system", content: "SYSTEM" },
      { role: "user", content: "what's on Thursday?\n\n/no_think" },
    ]);
  });

  it("qwen loop: runs a tool and feeds the result back to the model", async () => {
    const { run, ollama } = setup(
      [{ toolCalls: [{ name: "dummy_list_notes", arguments: {} }] }, { content: "You have one note: buy milk." }],
      [{ id: 1, text: "buy milk" }],
    );
    const result = await run("what are my notes?");
    expect(result).toEqual({ answer: "You have one note: buy milk.", toolRounds: 1, stopReason: "answered" });
    expect(ollama.requests[1]?.messages.slice(2)).toEqual([
      { role: "assistant", content: "", tool_calls: [{ function: { name: "dummy_list_notes", arguments: {} } }] },
      { role: "tool", tool_name: "dummy_list_notes", content: '{"notes":[{"id":1,"text":"buy milk"}]}' },
    ]);
  });

  it("qwen loop: offers the gateway's tools as Ollama function tools", async () => {
    const { run, ollama } = setup([{ content: "ok" }]);
    await run("hi");
    const tools = ollama.requests[0]?.tools ?? [];
    expect(tools.map((t) => t.function.name)).toEqual(["dummy_list_notes", "dummy_add_note", "mail_read_inbox", "mail_send"]);
    const addNote = tools.find((t) => t.function.name === "dummy_add_note");
    expect(addNote?.type).toBe("function");
    expect(addNote?.function.parameters).toMatchObject({ type: "object", required: ["text"] });
    expect(addNote?.function.parameters).not.toHaveProperty("$schema");
  });

  it("qwen loop: another admin's turn is only offered admin tools", async () => {
    const { run, ollama } = setup([{ content: "ok" }]);
    await run("hi", {
      ctx: { caller: OTHER_ADMIN, conversationId: "c", turnId: "t", model: "qwen", signal: new AbortController().signal },
    });
    expect(ollama.requests[0]?.tools?.map((t) => t.function.name)).toEqual(["dummy_list_notes", "dummy_add_note"]);
  });

  it("qwen loop: a bad tool call comes back as an error the model can read, not a crash", async () => {
    const { run, ollama } = setup([
      { toolCalls: [{ name: "dummy_add_note", arguments: {} }, { name: "no_such_tool", arguments: {} }] },
      { content: "Sorry, I got that wrong." },
    ]);
    const result = await run("add a note");
    expect(result.stopReason).toBe("answered");
    const toolMessages = ollama.requests[1]?.messages.filter((m) => m.role === "tool").map((m) => m.content) ?? [];
    expect(toolMessages[0]).toMatch(/^Tool error \(invalid_input\)/);
    expect(toolMessages[1]).toBe('Tool error (unknown_tool): There is no tool called "no_such_tool".');
  });

  it("qwen loop: a tool call with arguments that are not JSON is refused, not run with the tool's defaults", async () => {
    const { run, ollama } = setup(
      [{ toolCalls: [{ name: "dummy_list_notes", arguments: {}, unparsed: "{filter: milk" }] }, { content: "Sorry." }],
      [{ id: 1, text: "buy milk" }],
    );
    await run("which notes mention milk?");
    const toolMessages = ollama.requests[1]?.messages.filter((m) => m.role === "tool").map((m) => m.content) ?? [];
    expect(toolMessages).toHaveLength(1);
    expect(toolMessages[0]).toMatch(/^Tool error \(invalid_input\): .*not valid JSON/);
    expect(toolMessages[0]).not.toContain("buy milk");
  });

  it(`qwen loop: stops after ${MAX_TOOL_CALLS} tool rounds and asks for a final answer without tools`, async () => {
    const forever: ScriptedReply = { toolCalls: [{ name: "dummy_list_notes", arguments: {} }] };
    const { run, ollama, gateway } = setup([...Array<ScriptedReply>(MAX_TOOL_CALLS).fill(forever), { content: "Best I can do." }]);
    const result = await run("loop forever");
    expect(result).toEqual({ answer: "Best I can do.", toolRounds: MAX_TOOL_CALLS, stopReason: "step_cap" });
    expect(ollama.requests).toHaveLength(MAX_TOOL_CALLS + 1);
    expect(gateway.turnState("t1").calls).toBe(MAX_TOOL_CALLS);
    const last = ollama.requests.at(-1);
    expect(last?.tools).toBeUndefined();
    expect(last?.messages.at(-1)?.content).toContain("You have used all your tool calls");
  });

  it("qwen loop: a model that still asks for tools after the cap gets none", async () => {
    const forever: ScriptedReply = { toolCalls: [{ name: "dummy_add_note", arguments: { text: "x" } }] };
    const { run, gateway } = setup(Array<ScriptedReply>(MAX_TOOL_CALLS + 1).fill(forever));
    const result = await run("loop forever");
    expect(result.stopReason).toBe("step_cap");
    expect(gateway.turnState("t1").calls).toBe(MAX_TOOL_CALLS);
    expect(await gateway.listDrafts()).toHaveLength(MAX_TOOL_CALLS);
  });

  it(`qwen loop: many tool calls in one reply still count against the ${MAX_TOOL_CALLS}-call cap`, async () => {
    const twenty = Array.from({ length: 20 }, (_, i) => ({ name: "dummy_add_note", arguments: { text: `note ${i}` } }));
    const { run, ollama, gateway } = setup([{ toolCalls: twenty }, { content: "Stopped at the limit." }]);
    const result = await run("add twenty notes");
    expect(result).toEqual({ answer: "Stopped at the limit.", toolRounds: 1, stopReason: "step_cap" });
    expect(gateway.turnState("t1").calls).toBe(MAX_TOOL_CALLS);
    expect(await gateway.listDrafts()).toHaveLength(MAX_TOOL_CALLS);
    const toolMessages = ollama.requests[1]?.messages.filter((m) => m.role === "tool") ?? [];
    expect(toolMessages).toHaveLength(20);
    expect(toolMessages.slice(MAX_TOOL_CALLS).every((m) => m.content.startsWith("Tool error (step_cap)"))).toBe(true);
    expect(ollama.requests[1]?.tools).toBeUndefined();
  });

  it("qwen loop: passes earlier turns and the thinking switch to the model", async () => {
    const { run, ollama } = setup([{ content: "ok" }]);
    await run("and Friday?", { think: true, history: [{ request: "what's on Thursday?", answer: "Nothing." }] });
    expect(ollama.requests[0]?.think).toBe(true);
    expect(ollama.requests[0]?.messages.map((m) => [m.role, m.content])).toEqual([
      ["system", "SYSTEM"],
      ["user", "what's on Thursday?"],
      ["assistant", "Nothing."],
      ["user", "and Friday?"],
    ]);
  });

  it("qwen loop: strips leaked <think> blocks and never returns an empty answer", async () => {
    const { run } = setup([{ content: "<think>hmm</think>  Done." }, { content: "<think>only thoughts</think>" }]);
    expect((await run("a")).answer).toBe("Done.");
    expect((await run("b")).answer).toContain('start your message with "ask Claude"');
  });

  it("qwen loop: with thinking off, the turn carries Qwen's /no_think switch, and earlier turns do not", async () => {
    const { run, ollama } = setup([{ content: "Good, you?" }]);
    await run("how are you doing?", { history: [{ request: "hey", answer: "Hey." }] });
    expect(ollama.requests[0]?.think).toBe(false);
    expect(ollama.requests[0]?.messages.map((m) => m.content)).toEqual(["SYSTEM", "hey", "Hey.", "how are you doing?\n\n/no_think"]);
  });

  it("qwen loop: with thinking on, the turn has no /no_think switch", async () => {
    const { run, ollama } = setup([{ content: "ok" }]);
    await run("a long ask", { think: true });
    expect(ollama.requests[0]?.messages.at(-1)?.content).toBe("a long ask");
  });

  it("qwen loop: qwen3:30b-a3b cannot switch thinking off, so a quick question asks Ollama to separate it and carries no /no_think", async () => {
    const { run, ollama } = setup([{ content: "Good, you?" }]);
    await run("how are you doing?", { model: "qwen3:30b-a3b" });
    expect(ollama.requests[0]?.think).toBe(true);
    expect(ollama.requests[0]?.messages.at(-1)?.content).toBe("how are you doing?");
  });

  it("qwen loop: qwen3:8b keeps think off and /no_think on a quick question", async () => {
    const { run, ollama } = setup([{ content: "Good, you?" }]);
    await run("how are you doing?", { model: "qwen3:8b" });
    expect(ollama.requests[0]?.think).toBe(false);
    expect(ollama.requests[0]?.messages.at(-1)?.content).toBe("how are you doing?\n\n/no_think");
  });

  it("thinking support: only the 30B-A3B and 235B tags always think; the 8B and the instruct builds can switch it off", () => {
    expect(thinkingCanBeOff("qwen3:30b-a3b")).toBe(false);
    expect(thinkingCanBeOff("qwen3:30b-a3b-q4_K_M")).toBe(false);
    expect(thinkingCanBeOff("qwen3:30b-a3b-thinking-2507-q4_K_M")).toBe(false);
    expect(thinkingCanBeOff("qwen3:8b")).toBe(true);
    expect(thinkingCanBeOff("qwen3:30b-a3b-instruct-2507-q4_K_M")).toBe(true);
  });

  it("thinking support: the short tags qwen3:30b and qwen3:235b are the same always-thinking weights, so they never get think:false", () => {
    // Same model layer digest on the Ollama registry as 30b-a3b and 235b-a22b (checked 9 Dec 2026).
    expect(thinkingCanBeOff("qwen3:30b")).toBe(false);
    expect(thinkingCanBeOff("qwen3:235b")).toBe(false);
    expect(thinkingCanBeOff("qwen3:30b-instruct-2507-q4_K_M")).toBe(true);
    expect(thinkingCanBeOff("qwen3:32b")).toBe(true);
  });

  it("qwen loop: an instruct build gets think:false and no /no_think, even when asked to think", async () => {
    // The instruct builds have no thinking and do not know /no_think; it would only be noise in the turn.
    for (const think of [false, true]) {
      const { run, ollama } = setup([{ content: "Both answered." }]);
      await run("What's on Thursday? And did Nora write?", { think, model: "qwen3:30b-a3b-instruct-2507-q4_K_M" });
      expect(ollama.requests[0]?.think).toBe(false);
      expect(ollama.requests[0]?.messages.at(-1)?.content).toBe("What's on Thursday? And did Nora write?");
    }
  });

  it("thinking support: only the instruct builds have no thinking at all", () => {
    expect(hasNoThinking("qwen3:30b-a3b-instruct-2507-q4_K_M")).toBe(true);
    expect(hasNoThinking("qwen3:30b-instruct-2507-q4_K_M")).toBe(true);
    expect(hasNoThinking("qwen3:4b-instruct-2507-q4_K_M")).toBe(true);
    expect(hasNoThinking("qwen3:30b-a3b")).toBe(false);
    expect(hasNoThinking("qwen3:8b")).toBe(false);
    expect(hasNoThinking("qwen3:30b-a3b-thinking-2507-q4_K_M")).toBe(false);
  });

  it("qwen loop: reasoning in <think> blocks is never streamed to Majed", async () => {
    const { run, deltas } = setup([{ content: "<think>the user is asking how I am</think>Good, you?" }]);
    await run("how are you doing?");
    expect(deltas.join("")).toBe("Good, you?");
  });
});

describe("thinking stream filter", () => {
  const feed = (chunks: string[]) => {
    const out: string[] = [];
    const push = withoutThinkingStream((t) => out.push(t));
    for (const chunk of chunks) push(chunk);
    return out.join("");
  };

  it("thinking stream filter: drops a <think> block whose tags are split across chunks", () => {
    expect(feed(["<thi", "nk>let me check the cal", "endar</th", "ink>Nothing ", "on Thursday."])).toBe("Nothing on Thursday.");
  });

  it("thinking stream filter: drops thinking cut off before its closing tag", () => {
    expect(feed(["Sure. <think>still thinking"])).toBe("Sure. ");
  });

  it("thinking stream filter: passes plain text and lone angle brackets through unchanged", () => {
    expect(feed(["a < b", " and <b>bold</b> ", "<"])).toBe("a < b and <b>bold</b> ");
  });
});

describe("qwen loop: context window", () => {
  it("qwen loop: big tool results are cut so the request fits, and the question is still in it (morning summary said only 'drafted')", async () => {
    const big = "x".repeat(40_000);
    const { run, ollama } = setup(
      // Three results at the gateway's 16,000-character cap: about 16,000 tokens, twice this 8,192 window.
      [{ toolCalls: [1, 2, 3].map(() => ({ name: "dummy_list_notes", arguments: {} })) }, { content: "Here is your summary." }],
      [{ id: 1, text: big }],
    );
    await run("give me my morning summary");
    const sent = ollama.requests[1]!.messages;
    const chars = sent.reduce((sum, m) => sum + m.content.length + 16, 0) + JSON.stringify(ollama.requests[1]!.tools ?? []).length;
    expect(Math.ceil(chars / 3)).toBeLessThanOrEqual(8192 - 2048);
    expect(sent.some((m) => m.role === "user" && m.content.startsWith("give me my morning summary"))).toBe(true);
    expect(sent.find((m) => m.role === "tool")?.content).toContain("[Cut here");
  });

  it("qwen loop: small requests are sent untouched", async () => {
    const { run, ollama } = setup([{ toolCalls: [{ name: "dummy_list_notes", arguments: {} }] }, { content: "One note." }], [{ id: 1, text: "buy milk" }]);
    await run("what are my notes?");
    expect(ollama.requests[1]!.messages.find((m) => m.role === "tool")?.content).not.toContain("[Cut here");
  });
});
