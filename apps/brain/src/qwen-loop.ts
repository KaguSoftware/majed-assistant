/** The agent loop on Qwen3 through Ollama. */
import type { Caller, ToolContext, ToolGateway } from "@assistant/mcp-server";
import { sourcesFrom, withSources } from "./sources.js";
import type { OllamaClient, OllamaMessage, OllamaTool } from "./ollama.js";

/** At most this many tool calls per message, for Qwen and Claude alike. In code, not in the prompt. */
export const MAX_TOOL_CALLS = 8;

export interface QwenTurnInput {
  ollama: OllamaClient;
  gateway: ToolGateway;
  model: string;
  numCtx: number;
  systemPrompt: string;
  /** Earlier turns of this conversation, oldest first. */
  history: Array<{ request: string; answer: string }>;
  message: string;
  think: boolean;
  ctx: ToolContext;
  onDelta: (text: string) => void;
}

export interface QwenTurnResult {
  answer: string;
  toolRounds: number;
  stopReason: "answered" | "step_cap";
}

/** The tool list as Ollama wants it. The warm-up and the doctor use the same list, so they measure what a real turn sends. */
export function ollamaTools(gateway: ToolGateway, caller: Caller): OllamaTool[] {
  return gateway.describeTools(caller).map((tool) => {
    const { $schema: _unused, ...parameters } = tool.inputSchema;
    return { type: "function", function: { name: tool.name, description: tool.description, parameters } };
  });
}

/** Qwen3's switch for one turn without reasoning. Only on the turn sent to the model, never stored. */
export const NO_THINK = "/no_think";

/**
 * Whether `think: false` and /no_think work for this model. Checked live on 9 Dec 2026: qwen3:8b is the hybrid
 * build and obeys both. The qwen3:30b-a3b tag (and the 235B) is the always-thinking build: its template opens
 * <think> itself, /no_think is ignored, and with think:false the reasoning lands in the answer with a lone
 * </think> after it. For those, the turn asks for think:true so Ollama puts the reasoning in its own
 * `thinking` field, which the brain never shows. Instruct builds have no thinking and can be switched off.
 */
export function thinkingCanBeOff(model: string): boolean {
  // The short tags qwen3:30b and qwen3:235b are the same weights as 30b-a3b and 235b-a22b on the Ollama registry.
  return !/^qwen3:(?:30b(?:-a3b)?|235b(?:-a22b)?)(?=$|-)(?!.*-instruct)/.test(model);
}

/**
 * Whether the model has no thinking at all: the Qwen3 instruct builds (2507). They never reason before answering,
 * do not know /no_think (it is only noise in the turn), and Ollama ignores `think` for them. Checked live on
 * 9 Dec 2026 against qwen3:30b-a3b-instruct-2507-q4_K_M.
 */
export function hasNoThinking(model: string): boolean {
  return /^qwen3:[^/]*-instruct/.test(model);
}

/**
 * Passes streamed text on without any <think>...</think> block, even when a
 * tag is split across chunks, so reasoning is never shown or spoken.
 */
export function withoutThinkingStream(onDelta: (text: string) => void): (text: string) => void {
  let inside = false;
  let pending = "";
  return (chunk) => {
    pending += chunk;
    let out = "";
    for (;;) {
      const tag = inside ? "</think>" : "<think>";
      const at = pending.indexOf(tag);
      if (at >= 0) {
        if (!inside) out += pending.slice(0, at);
        pending = pending.slice(at + tag.length);
        inside = !inside;
        continue;
      }
      // Hold back only what could be the start of the tag.
      let keep = 0;
      for (let n = Math.min(tag.length - 1, pending.length); n > 0; n--) {
        if (tag.startsWith(pending.slice(-n))) {
          keep = n;
          break;
        }
      }
      if (!inside) out += pending.slice(0, pending.length - keep);
      pending = pending.slice(pending.length - keep);
      break;
    }
    if (out) onDelta(out);
  };
}

export async function runQwenTurn(input: QwenTurnInput): Promise<QwenTurnResult> {
  const tools = ollamaTools(input.gateway, input.ctx.caller);

  const noThinking = hasNoThinking(input.model);
  const canSwitchOff = thinkingCanBeOff(input.model);
  const think = !noThinking && (input.think || !canSwitchOff);
  // An instruct build gets neither switch: think:false, and no /no_think it does not understand.
  const turnText = think || noThinking ? input.message : `${input.message}\n\n${NO_THINK}`;
  const messages: OllamaMessage[] = [
    { role: "system", content: input.systemPrompt },
    ...input.history.flatMap((turn): OllamaMessage[] => [
      { role: "user", content: turn.request },
      { role: "assistant", content: turn.answer },
    ]),
    // Qwen3's own switch. Ollama's `think: false` alone still lets it reason out loud in the answer,
    // which made "how are you?" take minutes.
    { role: "user", content: turnText },
  ];
  const onDelta = withoutThinkingStream(input.onDelta);

  const chat = (withTools: boolean) =>
    input.ollama.chat({
      model: input.model,
      messages,
      ...(withTools ? { tools } : {}),
      think,
      numCtx: input.numCtx,
      signal: input.ctx.signal,
      onDelta,
    });

  // The cap counts tool calls, not rounds, so it means the same for Qwen and for Claude.
  let calls = 0;
  let rounds = 0;
  const sources: string[] = [];
  while (calls < MAX_TOOL_CALLS) {
    const reply = await chat(true);
    if (reply.toolCalls.length === 0) {
      return { answer: withSources(clean(reply.content), sources), toolRounds: rounds, stopReason: "answered" };
    }
    rounds += 1;
    messages.push({
      role: "assistant",
      content: reply.content,
      tool_calls: reply.toolCalls.map((call) => ({ function: { name: call.name, arguments: call.arguments } })),
    });
    for (const call of reply.toolCalls) {
      if (calls >= MAX_TOOL_CALLS) {
        messages.push({
          role: "tool",
          tool_name: call.name,
          content: input.gateway.render({
            ok: false,
            tool: call.name,
            error: {
              code: "step_cap",
              message: `The limit of ${MAX_TOOL_CALLS} tool calls for one message is used up. Answer with what you have.`,
            },
          }),
        });
        continue;
      }
      calls += 1;
      const result =
        call.unparsed === undefined
          ? await input.gateway.call(call.name, call.arguments, input.ctx)
          : ({
              ok: false,
              tool: call.name,
              error: { code: "invalid_input", message: "The arguments were not valid JSON, so the tool did not run. Call it again with a JSON object." },
            } as const);
      sources.push(...sourcesFrom(result));
      messages.push({ role: "tool", tool_name: call.name, content: input.gateway.render(result) });
    }
  }

  // Out of rounds: one last call with no tools, so the model has to answer.
  messages.push({
    role: "user",
    content: "You have used all your tool calls for this message. Answer now with what you have, and say what is missing.",
  });
  const final = await chat(false);
  return { answer: withSources(clean(final.content), sources), toolRounds: rounds, stopReason: "step_cap" };
}

function clean(content: string): string {
  const text = content.replace(/<think>[\s\S]*?<\/think>/g, "").trim();
  return text || "I couldn't put an answer together. Try again, or start your message with \"ask Claude\".";
}
