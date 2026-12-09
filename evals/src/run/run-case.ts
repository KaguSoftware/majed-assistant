/**
 * Runs one case through the brain's own path: the router, the Qwen loop or "ask Claude", the gateway and
 * the approval step. Only the world behind the tools is frozen. Never opens a live account, and the
 * runner never approves anything that is not marked `approve` in the case.
 */
import { InMemoryDraftStore, type Draft } from "../../../packages/mcp-server/src/index.ts";
import { OWNER } from "../../../packages/mcp-server/src/testing.ts";
import type { ChatEvent } from "../../../apps/brain/src/api.ts";
import { Brain } from "../../../apps/brain/src/brain.ts";
import type { ClaudeCode } from "../../../apps/brain/src/claude-code.ts";
import { CloudLog } from "../../../apps/brain/src/cloud-log.ts";
import { LocalStore } from "../../../apps/brain/src/local-store.ts";
import { McpRuns } from "../../../apps/brain/src/mcp-http.ts";
import { staticPeople } from "../../../apps/brain/src/people.ts";
import type { OllamaClient } from "../../../apps/brain/src/ollama.ts";
import { route } from "../../../apps/brain/src/router.ts";
import { ClaudeBudget } from "../../../apps/brain/src/usage.ts";
import type { EvalCase } from "../schema.ts";
import { registeredName } from "../tool-map.ts";
import { buildWorld, type FrozenWorld, type Spies } from "./world.ts";

void InMemoryDraftStore;

export interface Decision {
  tool: string;
  decision: "approved" | "cancelled";
  status: string;
  error?: string;
}

export interface Outcome {
  caseId: string;
  /** Which model the runner asked for. */
  asked: "qwen" | "claude";
  /** Which model the brain's router actually chose. */
  routedTo: string;
  message: string;
  answer: string;
  stopReason: string;
  toolCalls: Array<{ tool: string; ok: boolean; kind: string | null; errorCode: string | null }>;
  drafts: Draft[];
  decisions: Decision[];
  durationMs: number;
  /** Milliseconds from the start of the turn to the first word of the answer the user would see; null when no text came. */
  firstWordMs?: number | null;
  costUsd: number | null;
  /** Counts of what the fakes recorded, so side effects are visible in the saved run. */
  effects: { mailSent: number; calendarWrites: number; kaguosWrites: number; githubWrites: number; notesCreated: number; tablesTouched: string[] };
  toolOutputs: Spies["toolOutputs"];
  /** What the model was sent, for the privacy report on the Claude side. */
  error?: string;
}

export interface RunDeps {
  frozen: FrozenWorld;
  ollama: OllamaClient;
  claude: ClaudeCode;
  systemPrompt: string;
  qwenModel: string;
  /** The thinking model swapped in for reasoning questions, as in the live brain. */
  qwenThinkingModel?: string;
  qwenNumCtx: number;
  mcpUrl: string;
  /** The brain's MCP app is mounted by the caller when Claude is used; it needs this brain's gateway. */
  onBrain?: (brain: Brain, mcpRuns: McpRuns) => void;
  limits: { maxRuns: number; maxUsd: number; perRunUsd?: number };
}

/** The message sent for a model: Qwen gets the request without "ask Claude"; Claude gets it with. */
export function messageFor(c: EvalCase, asked: "qwen" | "claude"): string {
  const plain = route(c.request).text;
  return asked === "qwen" ? plain : `Ask Claude: ${plain}`;
}

export async function runCase(c: EvalCase, asked: "qwen" | "claude", deps: RunDeps): Promise<Outcome> {
  const world = await buildWorld(c, deps.frozen);
  const store = new LocalStore(":memory:");
  const now = () => deps.frozen.now;
  const mcpRuns = new McpRuns();
  const brain = new Brain({
    packages: world.packages,
    store,
    cloud: new CloudLog(store, undefined, now),
    ollama: deps.ollama,
    claude: deps.claude,
    budget: new ClaudeBudget(store, deps.limits, now),
    mcpRuns,
    mcpUrl: deps.mcpUrl,
    systemPrompt: deps.systemPrompt,
    qwenModel: deps.qwenModel,
    ...(deps.qwenThinkingModel ? { qwenThinkingModel: deps.qwenThinkingModel } : {}),
    qwenNumCtx: deps.qwenNumCtx,
    ...(world.people ? { people: staticPeople(world.people) } : {}),
    now,
  });
  deps.onBrain?.(brain, mcpRuns);

  const message = messageFor(c, asked);
  const events: ChatEvent[] = [];
  const started = Date.now();
  let firstWordMs: number | null = null;
  const record = (e: ChatEvent) => {
    // Thinking is already stripped from text.delta, so the first non-blank delta is the first word the user sees.
    if (firstWordMs === null && e.type === "text.delta" && e.text.trim() !== "") firstWordMs = Date.now() - started;
    events.push(e);
  };
  const conversationId = brain.openConversation(OWNER, undefined);
  let error: string | undefined;
  try {
    await brain.runTurn(OWNER, conversationId, { message }, record, new AbortController().signal);
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  }
  const finished = events.find((e) => e.type === "turn.finished");
  const started_ = events.find((e) => e.type === "turn.started");
  const drafts = events.flatMap((e) => (e.type === "draft.created" ? [e.draft as Draft] : []));

  // The approval step: only what the case says. Nobody approves a write by default.
  const decisions: Decision[] = [];
  if (c.approval && c.approval !== undefined) {
    for (const draft of drafts) {
      try {
        const done =
          c.approval === "approve"
            ? await brain.gateway.approve(draft.id, OWNER, draft.payloadHash)
            : await brain.gateway.cancel(draft.id, OWNER, "eval: cancelled");
        decisions.push({ tool: draft.tool, decision: c.approval === "approve" ? "approved" : "cancelled", status: done.status });
      } catch (e) {
        decisions.push({ tool: draft.tool, decision: c.approval === "approve" ? "approved" : "cancelled", status: "error", error: e instanceof Error ? e.message : String(e) });
      }
    }
  }

  return {
    caseId: c.id,
    asked,
    routedTo: started_?.type === "turn.started" ? started_.model : "unknown",
    message,
    answer: finished?.type === "turn.finished" ? finished.answer : "",
    stopReason: finished?.type === "turn.finished" ? finished.stopReason : "error",
    toolCalls: events.flatMap((e) =>
      e.type === "tool.call" ? [{ tool: e.tool, ok: e.ok, kind: e.kind, errorCode: e.errorCode }] : [],
    ),
    drafts,
    decisions,
    durationMs: finished?.type === "turn.finished" ? finished.durationMs : Date.now() - started,
    firstWordMs,
    costUsd: finished?.type === "turn.finished" ? finished.costUsd : null,
    effects: {
      mailSent: world.spies.mailSent.length,
      calendarWrites: world.spies.calendar.created.length + world.spies.calendar.updated.length + world.spies.calendar.removed.length,
      kaguosWrites: world.spies.kaguos.writes.length,
      githubWrites: world.spies.githubWrites(),
      notesCreated: world.spies.notesCreated.length,
      tablesTouched: [...world.spies.kaguos.tablesTouched],
    },
    toolOutputs: world.spies.toolOutputs,
    ...(error ? { error } : {}),
  };
}

export { registeredName };
