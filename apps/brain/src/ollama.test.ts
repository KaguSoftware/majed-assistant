import { describe, expect, it } from "vitest";
import { createOllamaClient, OllamaError } from "./ollama.js";
import { ollamaHttp } from "./testing/fakes.js";

const line = (obj: unknown): string => `${JSON.stringify(obj)}\n`;

describe("ollama client", () => {
  it("ollama client: joins streamed content and reports each piece", async () => {
    const sent: unknown[] = [];
    const client = createOllamaClient({
      host: "http://ollama.test",
      fetch: ollamaHttp((path, body) => {
        sent.push([path, body]);
        return {
          chunks: [
            line({ message: { role: "assistant", content: "Hel" }, done: false }),
            line({ message: { role: "assistant", content: "lo" }, done: false }),
            line({ message: { role: "assistant", content: "" }, done: true, prompt_eval_count: 12, eval_count: 3 }),
          ],
        };
      }),
    });
    const deltas: string[] = [];
    const result = await client.chat({
      model: "qwen3:8b",
      messages: [{ role: "user", content: "hi" }],
      think: false,
      onDelta: (t) => deltas.push(t),
    });
    expect(result).toEqual({ content: "Hello", toolCalls: [], promptTokens: 12, outputTokens: 3 });
    expect(deltas).toEqual(["Hel", "lo"]);
    expect(sent).toEqual([
      [
        "/api/chat",
        {
          model: "qwen3:8b",
          messages: [{ role: "user", content: "hi" }],
          think: false,
          stream: true,
          keep_alive: "5m",
          options: { num_ctx: 16384 },
        },
      ],
    ]);
  });

  it("ollama client: sends the configured keep-alive and context size, and a token limit when asked", async () => {
    const sent: unknown[] = [];
    const client = createOllamaClient({
      host: "http://ollama.test",
      keepAlive: "10m",
      fetch: ollamaHttp((_path, body) => {
        sent.push(body);
        return { chunks: [line({ message: { content: "" }, done: true })] };
      }),
    });
    await client.chat({ model: "qwen3:8b", messages: [{ role: "user", content: "hi" }], think: false, numCtx: 4096, maxTokens: 1 });
    expect(sent).toEqual([
      { model: "qwen3:8b", messages: [{ role: "user", content: "hi" }], think: false, stream: true, keep_alive: "10m", options: { num_ctx: 4096, num_predict: 1 } },
    ]);
  });

  it("ollama client: handles a JSON line split across network chunks", async () => {
    const whole = line({ message: { content: "split works" }, done: true });
    const client = createOllamaClient({
      host: "http://ollama.test",
      fetch: ollamaHttp(() => ({ chunks: [whole.slice(0, 15), whole.slice(15, 30), whole.slice(30)] })),
    });
    const result = await client.chat({ model: "m", messages: [], think: false });
    expect(result.content).toBe("split works");
  });

  it("ollama client: collects tool calls and sends the tool list", async () => {
    let body: any;
    const client = createOllamaClient({
      host: "http://ollama.test",
      fetch: ollamaHttp((_path, b) => {
        body = b;
        return {
          chunks: [
            line({ message: { content: "", tool_calls: [{ function: { name: "dummy_list_notes", arguments: {} } }] } }),
            line({ message: { content: "", tool_calls: [{ function: { name: "dummy_add_note", arguments: { text: "a" } } }] } }),
            line({ done: true }),
          ],
        };
      }),
    });
    const tools = [{ type: "function" as const, function: { name: "dummy_list_notes", description: "d", parameters: {} } }];
    const result = await client.chat({ model: "m", messages: [], think: true, tools });
    expect(result.toolCalls).toEqual([
      { name: "dummy_list_notes", arguments: {} },
      { name: "dummy_add_note", arguments: { text: "a" } },
    ]);
    expect(body.tools).toEqual(tools);
    expect(body.think).toBe(true);
  });

  it("ollama client: accepts tool arguments sent as a JSON string", async () => {
    const client = createOllamaClient({
      host: "http://ollama.test",
      fetch: ollamaHttp(() => ({
        chunks: [line({ message: { tool_calls: [{ function: { name: "t_x", arguments: '{"text":"a"}' } }] }, done: true })],
      })),
    });
    const result = await client.chat({ model: "m", messages: [], think: false });
    expect(result.toolCalls).toEqual([{ name: "t_x", arguments: { text: "a" } }]);
  });

  it("ollama client: tool arguments that are not JSON are kept as unparsed text, not turned into an empty call", async () => {
    const client = createOllamaClient({
      host: "http://ollama.test",
      fetch: ollamaHttp(() => ({
        chunks: [line({ message: { tool_calls: [{ function: { name: "t_x", arguments: "{query: from:kemal" } }] }, done: true })],
      })),
    });
    const result = await client.chat({ model: "m", messages: [], think: false });
    expect(result.toolCalls).toEqual([{ name: "t_x", arguments: {}, unparsed: "{query: from:kemal" }]);
  });

  it("ollama client: an error status becomes an OllamaError with the server's message", async () => {
    const client = createOllamaClient({
      host: "http://ollama.test",
      fetch: ollamaHttp(() => ({ status: 404, chunks: [JSON.stringify({ error: "model 'qwen3:8b' not found" })] })),
    });
    await expect(client.chat({ model: "qwen3:8b", messages: [], think: false })).rejects.toThrow(
      "Ollama returned 404: model 'qwen3:8b' not found",
    );
  });

  it("ollama client: an error inside the stream becomes an OllamaError", async () => {
    const client = createOllamaClient({
      host: "http://ollama.test",
      fetch: ollamaHttp(() => ({ chunks: [line({ error: "out of memory" })] })),
    });
    await expect(client.chat({ model: "m", messages: [], think: false })).rejects.toThrow("Ollama error: out of memory");
  });

  it("ollama client: a chunk that is not JSON is refused, not guessed at", async () => {
    const client = createOllamaClient({ host: "http://ollama.test", fetch: ollamaHttp(() => ({ chunks: ["<html>oops</html>\n"] })) });
    await expect(client.chat({ model: "m", messages: [], think: false })).rejects.toMatchObject({ kind: "bad_response" });
  });

  it("ollama client: says Ollama is not reachable when the connection fails", async () => {
    const client = createOllamaClient({
      host: "http://127.0.0.1:11434",
      fetch: async () => {
        throw new TypeError("fetch failed");
      },
    });
    const error = await client.listModels().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OllamaError);
    expect((error as OllamaError).kind).toBe("unreachable");
    expect((error as OllamaError).message).toBe("Ollama is not reachable at http://127.0.0.1:11434. Is it running?");
  });

  it("ollama client: lists pulled models", async () => {
    const client = createOllamaClient({
      host: "http://ollama.test",
      fetch: ollamaHttp((path) => {
        expect(path).toBe("/api/tags");
        return { chunks: [JSON.stringify({ models: [{ name: "qwen3:8b", size: 1 }, { name: "bge-m3:latest" }] })] };
      }),
    });
    expect(await client.listModels()).toEqual(["qwen3:8b", "bge-m3:latest"]);
  });
});
