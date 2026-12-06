import { defineReadTool, InMemoryDraftStore, ToolGateway } from "@assistant/mcp-server";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { runQwenTurn } from "./qwen-loop.js";
import { sourcesFrom, withSources } from "./sources.js";
import { fakeOllama, OWNER } from "./testing/fakes.js";

const read = (tool: string, output: unknown) => ({ ok: true as const, kind: "read" as const, tool, output, privacy: "standard" as const, untrusted: true });

describe("sources", () => {
  it("sources: notes results give their citations, web results give their links", () => {
    expect(sourcesFrom(read("memory_search_notes", { results: [{ citation: "[Apple Notes: Plan]" }] }))).toEqual(["[Apple Notes: Plan]"]);
    expect(sourcesFrom(read("web_search", { results: [{ url: "https://example.com/a" }, { url: "javascript:alert(1)" }] }))).toEqual(["https://example.com/a"]);
  });

  it("sources: other tools, failures and empty results give nothing", () => {
    expect(sourcesFrom(read("mail_read_inbox", { results: [{ citation: "x" }] }))).toEqual([]);
    expect(sourcesFrom(read("memory_search_notes", { results: [], message: "Nothing relevant in the notes." }))).toEqual([]);
    expect(sourcesFrom({ ok: false, tool: "memory_search_notes", error: { code: "tool_failed", message: "x" } })).toEqual([]);
  });

  it("sources: duplicates are listed once and the list is capped at five", () => {
    const line = withSources("Answer.", ["a", "a", "b", "c", "d", "e", "f"]);
    expect(line).toBe("Answer.\n\nSources: a; b; c; d; e");
  });

  it("sources: no sources leaves the answer unchanged", () => {
    expect(withSources("Answer.", [])).toBe("Answer.");
  });

  it("qwen loop: a notes answer gets a Sources line even when the model writes none", async () => {
    const notes = defineReadTool({
      name: "memory_search_notes",
      description: "Searches notes, for tests.",
      audience: "owner",
      privacy: "standard",
      untrusted: true,
      egress: false,
      input: z.object({ query: z.string() }),
      output: z.object({ results: z.array(z.object({ citation: z.string(), text: z.string() })) }),
      run: async () => ({ results: [{ citation: "[Apple Notes: Estimation]", text: "Use function points." }] }),
    });
    const gateway = new ToolGateway({ packages: [{ name: "memory", tools: [notes] }], store: new InMemoryDraftStore() });
    const result = await runQwenTurn({
      ollama: fakeOllama([{ toolCalls: [{ name: "memory_search_notes", arguments: { query: "estimation" } }] }, { content: "Use function points." }]),
      gateway,
      model: "qwen3:8b",
      numCtx: 8192,
      systemPrompt: "SYSTEM",
      history: [],
      message: "how do I estimate?",
      think: false,
      ctx: { caller: OWNER, conversationId: "c", turnId: "t", model: "qwen", signal: new AbortController().signal },
      onDelta: () => {},
    });
    expect(result.answer).toBe("Use function points.\n\nSources: [Apple Notes: Estimation]");
  });
});
