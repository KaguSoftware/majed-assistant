/** A small client for Ollama's /api/chat, with streaming and tool calls. */
import { z } from "zod";
import { keepAliveValue, type ModelFacts } from "./model-memory.js";

export interface OllamaToolCall {
  name: string;
  arguments: Record<string, unknown>;
  /** The raw arguments when the model sent text that is not a JSON object. The call must not run. */
  unparsed?: string;
}

export interface OllamaMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  /** On assistant messages that asked for tools. */
  tool_calls?: Array<{ function: OllamaToolCall }>;
  /** On tool messages: which tool this result is from. */
  tool_name?: string;
}

export interface OllamaTool {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export interface ChatRequest {
  model: string;
  messages: OllamaMessage[];
  tools?: OllamaTool[];
  think: boolean;
  numCtx?: number;
  /** Stop after this many tokens. The warm-up asks for one. */
  maxTokens?: number;
  signal?: AbortSignal;
  /** Called with each piece of the answer as it streams. */
  onDelta?: (text: string) => void;
}

export interface ChatResult {
  content: string;
  toolCalls: OllamaToolCall[];
  promptTokens: number | undefined;
  outputTokens: number | undefined;
}

export interface OllamaClient {
  chat(request: ChatRequest): Promise<ChatResult>;
  /** Names of the models that are pulled, e.g. "qwen3:8b". */
  listModels(): Promise<string[]>;
  /** Names of the models that are in memory right now. */
  loadedModels(): Promise<string[]>;
  /** Takes the model out of memory at once. */
  unload(model: string): Promise<void>;
  /** The model's file size and attention sizes, for the memory check. Undefined when Ollama does not list them. */
  modelFacts?(model: string): Promise<ModelFacts | undefined>;
}

export class OllamaError extends Error {
  constructor(
    message: string,
    readonly kind: "unreachable" | "http" | "bad_response",
  ) {
    super(message);
    this.name = "OllamaError";
  }
}

// Model output is validated like any other outside input.
const ToolCallSchema = z.object({
  function: z.object({
    name: z.string().min(1),
    // Documented as an object; some models send a JSON string.
    arguments: z.union([z.record(z.string(), z.unknown()), z.string()]).optional(),
  }),
});

const ChunkSchema = z.object({
  message: z
    .object({
      content: z.string().optional(),
      thinking: z.string().optional(),
      tool_calls: z.array(ToolCallSchema).optional(),
    })
    .optional(),
  done: z.boolean().optional(),
  error: z.string().optional(),
  prompt_eval_count: z.number().optional(),
  eval_count: z.number().optional(),
});

const TagsSchema = z.object({ models: z.array(z.object({ name: z.string() })) });
const SizedTagsSchema = z.object({ models: z.array(z.object({ name: z.string(), size: z.number().positive() })) });
const ShowSchema = z.object({ model_info: z.record(z.string(), z.unknown()) });
/** A count from /api/show's model_info. Some models list one per layer; the largest is used. */
const InfoNumberSchema = z.union([z.number().int().positive(), z.array(z.number().int().nonnegative()).nonempty().transform((a) => Math.max(...a))]);

/** Reads what the memory check needs from /api/show's model_info; undefined when a size is missing. */
export function factsFromModelInfo(info: Record<string, unknown>, weightsBytes: number): ModelFacts | undefined {
  const arch = z.string().min(1).safeParse(info["general.architecture"]);
  if (!arch.success) return undefined;
  const num = (key: string): number | undefined => {
    const parsed = InfoNumberSchema.safeParse(info[`${arch.data}.${key}`]);
    return parsed.success && parsed.data > 0 ? parsed.data : undefined;
  };
  const heads = num("attention.head_count");
  const perHead = heads && num("embedding_length") ? num("embedding_length")! / heads : undefined;
  const layers = num("block_count");
  const kvHeads = num("attention.head_count_kv") ?? heads;
  const keyLength = num("attention.key_length") ?? perHead;
  const valueLength = num("attention.value_length") ?? perHead;
  if (!layers || !kvHeads || !keyLength || !valueLength) return undefined;
  return { weightsBytes, layers, kvHeads, keyLength, valueLength };
}

/** Used when the caller does not pass a context size. Must hold the system prompt, every tool and the conversation. */
export const DEFAULT_NUM_CTX = 16384;

/** Used when the client is made without a keep-alive. The brain passes QWEN_KEEP_ALIVE. */
export const DEFAULT_KEEP_ALIVE = "5m";

/**
 * `keepAlive` is how long Ollama keeps the model loaded after a request. While
 * it stays loaded, Ollama remembers the prompt and tool list it already read;
 * once it unloads, the next question waits for all of it to be read again.
 */
export function createOllamaClient(options: { host: string; fetch?: typeof fetch; keepAlive?: string }): OllamaClient {
  const doFetch = options.fetch ?? fetch;

  async function request(path: string, init?: RequestInit): Promise<Response> {
    let response: Response;
    try {
      response = await doFetch(`${options.host}${path}`, init);
    } catch (error) {
      if (init?.signal?.aborted) throw error;
      throw new OllamaError(`Ollama is not reachable at ${options.host}. Is it running?`, "unreachable");
    }
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      const parsed = z.object({ error: z.string() }).safeParse(safeJson(body));
      throw new OllamaError(
        `Ollama returned ${response.status}: ${parsed.success ? parsed.data.error : body.slice(0, 200)}`,
        "http",
      );
    }
    return response;
  }

  return {
    async listModels() {
      const response = await request("/api/tags");
      const parsed = TagsSchema.safeParse(await response.json().catch(() => undefined));
      if (!parsed.success) throw new OllamaError("Ollama's model list was not in the expected shape.", "bad_response");
      return parsed.data.models.map((m) => m.name);
    },

    async loadedModels() {
      const response = await request("/api/ps");
      const parsed = TagsSchema.safeParse(await response.json().catch(() => undefined));
      if (!parsed.success) throw new OllamaError("Ollama's list of loaded models was not in the expected shape.", "bad_response");
      return parsed.data.models.map((m) => m.name);
    },

    async modelFacts(model) {
      const tags = SizedTagsSchema.safeParse(await (await request("/api/tags")).json().catch(() => undefined));
      const size = tags.success ? tags.data.models.find((m) => m.name === model || m.name === `${model}:latest`)?.size : undefined;
      if (size === undefined) return undefined;
      const response = await request("/api/show", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model }),
      });
      const show = ShowSchema.safeParse(await response.json().catch(() => undefined));
      return show.success ? factsFromModelInfo(show.data.model_info, size) : undefined;
    },

    async unload(model) {
      // An empty request with keep_alive 0 is how Ollama is told to drop a model.
      const response = await request("/api/generate", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model, keep_alive: 0 }),
      });
      await response.text().catch(() => "");
    },

    async chat(req) {
      const response = await request("/api/chat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: req.model,
          messages: req.messages,
          ...(req.tools && req.tools.length > 0 ? { tools: req.tools } : {}),
          think: req.think,
          stream: true,
          keep_alive: keepAliveValue(options.keepAlive ?? DEFAULT_KEEP_ALIVE),
          options: { num_ctx: req.numCtx ?? DEFAULT_NUM_CTX, ...(req.maxTokens ? { num_predict: req.maxTokens } : {}) },
        }),
        ...(req.signal ? { signal: req.signal } : {}),
      });
      if (!response.body) throw new OllamaError("Ollama sent an empty response.", "bad_response");

      const result: ChatResult = { content: "", toolCalls: [], promptTokens: undefined, outputTokens: undefined };
      for await (const line of ndjsonLines(response.body)) {
        const chunk = ChunkSchema.safeParse(safeJson(line));
        if (!chunk.success) throw new OllamaError("Ollama sent a chunk that was not in the expected shape.", "bad_response");
        if (chunk.data.error) throw new OllamaError(`Ollama error: ${chunk.data.error}`, "http");
        const message = chunk.data.message;
        if (message?.content) {
          result.content += message.content;
          req.onDelta?.(message.content);
        }
        for (const call of message?.tool_calls ?? []) {
          result.toolCalls.push({ name: call.function.name, ...toArguments(call.function.arguments) });
        }
        if (chunk.data.done) {
          result.promptTokens = chunk.data.prompt_eval_count;
          result.outputTokens = chunk.data.eval_count;
        }
      }
      return result;
    },
  };
}

function toArguments(raw: Record<string, unknown> | string | undefined): Pick<OllamaToolCall, "arguments" | "unparsed"> {
  if (raw === undefined) return { arguments: {} };
  if (typeof raw !== "string") return { arguments: raw };
  const parsed = z.record(z.string(), z.unknown()).safeParse(safeJson(raw));
  // Tool schemas drop unknown keys, so broken arguments must never reach a tool: it would run with its defaults.
  return parsed.success ? { arguments: parsed.data } : { arguments: {}, unparsed: raw };
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

async function* ndjsonLines(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const bytes of body) {
    buffer += decoder.decode(bytes, { stream: true });
    let newline: number;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line) yield line;
    }
  }
  buffer += decoder.decode();
  if (buffer.trim()) yield buffer.trim();
}
