import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { parseKeepAlive } from "./model-memory.js";

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

const flag = z
  .enum(["0", "1", "true", "false"])
  .default("0")
  .transform((v) => v === "1" || v === "true");

const optional = <T extends z.ZodType>(schema: T) =>
  z.preprocess((v) => (v === "" ? undefined : v), schema.optional());

/** Every setting the brain reads from the environment, by name. */
const EnvSchema = z.object({
  BRAIN_PORT: z.coerce.number().int().min(1).max(65535).default(8787),
  /** The MCP port is separate so the tunnel, which only maps BRAIN_PORT, can never reach it. */
  BRAIN_MCP_PORT: z.coerce.number().int().min(1).max(65535).default(8788),
  BRAIN_DATA_DIR: optional(z.string().min(1)),
  /** A long random token for calling the brain from this Mac (CLI, tests, local panel). */
  BRAIN_LOCAL_TOKEN: optional(z.string().min(32, "BRAIN_LOCAL_TOKEN must be at least 32 characters")),
  BRAIN_ENABLE_DUMMY_TOOLS: flag,
  /** Majed's user id in the Kagu OS Supabase project. */
  ASSISTANT_OWNER_USER_ID: optional(z.uuid()),
  SYSTEM_PROMPT_PATH: optional(z.string().min(1)),
  /** The folder that holds Majed's repos, whose names go into vocabulary.json. Default: ~/Developer/repos. */
  VOCABULARY_REPOS_DIR: optional(z.string().min(1)),
  /** GitHub logins, comma-separated, whose open PR titles may feed vocabulary.json besides mine (bots never count). */
  VOCABULARY_PR_AUTHORS: optional(z.string()),

  OLLAMA_HOST: z.url().default("http://127.0.0.1:11434"),
  /** The instruct build: no thinking, so most answers start in well under a second. */
  QWEN_MODEL: z.string().min(1).default("qwen3:30b-a3b-instruct-2507-q4_K_M"),
  /**
   * The thinking build, swapped in only for questions that need reasoning (sums, date math, free slots) while
   * QWEN_MODEL has no thinking. "off" (or empty) keeps everything on QWEN_MODEL.
   */
  QWEN_THINKING_MODEL: z
    .string()
    .default("qwen3:30b-a3b")
    .transform((v) => (v.trim() === "" || v.trim().toLowerCase() === "off" ? undefined : v.trim())),
  /** Seconds the thinking model stays in after its answer, for a follow-up reasoning question. 0 swaps back at once. */
  QWEN_THINKING_LINGER_S: z.coerce.number().int().min(0).max(3600).default(90),
  /**
   * Qwen's context window in tokens. It has to hold the system prompt, every tool and the conversation:
   * when it is too small Ollama silently cuts the start of the prompt, and the model loses tools and re-reads everything each turn.
   * `pnpm run doctor` checks that it is big enough ("qwen context").
   */
  QWEN_NUM_CTX: z.coerce.number().int().min(2048).default(16384),
  /**
   * How long Ollama keeps Qwen loaded after a question, e.g. "5m" or "30m"; "-1" keeps it loaded until I say
   * "offload now". Since 10 Dec it stays loaded by default (my call): the assistant should answer at once.
   */
  QWEN_KEEP_ALIVE: z
    .string()
    .min(1)
    .default("-1")
    .refine((v) => parseKeepAlive(v) !== undefined, 'QWEN_KEEP_ALIVE must look like "5m", "90s", "1h" or a number of seconds'),
  /** Minutes after my last voice question that the next one still continues the same conversation. */
  VOICE_CONTINUE_MINUTES: z.coerce.number().min(1).max(24 * 60).default(30),
  /** Load Qwen when the brain starts (at login), after the memory check, so the first question is fast. "no" turns it off. */
  QWEN_PRELOAD: z.enum(["yes", "no"]).default("yes"),
  /** Free memory, in GB, the brain wants before it loads Qwen. Default: a guess from the model's size. */
  QWEN_MIN_FREE_GB: optional(z.coerce.number().min(0)),

  /** Evals only: the model that grades answers, fixed so runs on different models compare. Default: the model under test. */
  EVAL_JUDGE_MODEL: optional(z.string().min(1)),

  CLAUDE_BIN: z.string().min(1).default("claude"),
  CLAUDE_MODEL: optional(z.string().min(1)),
  /** Built-in Claude Code tools the assistant's Claude may use, comma-separated. Empty for none. */
  CLAUDE_BUILTIN_TOOLS: z.string().default("WebSearch"),
  CLAUDE_TIMEOUT_MS: z.coerce.number().int().min(10_000).default(300_000),
  /** The daily limit on Claude: runs per day, and cost per day as reported by Claude Code. */
  CLAUDE_DAILY_MAX_RUNS: z.coerce.number().int().min(0).default(50),
  CLAUDE_DAILY_MAX_USD: z.coerce.number().min(0).default(5),
  /** The most one Claude run may cost, so runs at the same time can share the day's budget. */
  CLAUDE_PER_RUN_MAX_USD: z.coerce.number().min(0.01).default(2),

  KAGUOS_SUPABASE_URL: optional(z.url()),
  KAGUOS_SUPABASE_ANON_KEY: optional(z.string().min(1)),
});

export interface Config {
  port: number;
  mcpPort: number;
  dataDir: string;
  localToken: string | undefined;
  enableDummyTools: boolean;
  ownerUserId: string | undefined;
  systemPromptPath: string;
  vocabularyReposDir: string;
  vocabularyPrAuthors: string[];
  ollamaHost: string;
  qwenModel: string;
  qwenThinkingModel: string | undefined;
  qwenThinkingLingerMs: number;
  qwenNumCtx: number;
  qwenKeepAlive: string;
  /** Load Qwen at start-up, after the memory check. */
  qwenPreload: boolean;
  voiceContinueMs: number;
  qwenMinFreeGb: number | undefined;
  evalJudgeModel: string | undefined;
  claude: {
    bin: string;
    model: string | undefined;
    builtinTools: string[];
    timeoutMs: number;
    dailyMaxRuns: number;
    dailyMaxUsd: number;
    perRunMaxUsd: number;
  };
  supabase: { url: string; anonKey: string } | undefined;
}

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    throw new Error(`Invalid brain configuration:\n${z.prettifyError(parsed.error)}`);
  }
  const e = parsed.data;
  return {
    port: e.BRAIN_PORT,
    mcpPort: e.BRAIN_MCP_PORT,
    dataDir: path.resolve(REPO_ROOT, e.BRAIN_DATA_DIR ?? "data"),
    localToken: e.BRAIN_LOCAL_TOKEN,
    enableDummyTools: e.BRAIN_ENABLE_DUMMY_TOOLS,
    ownerUserId: e.ASSISTANT_OWNER_USER_ID,
    systemPromptPath: path.resolve(REPO_ROOT, e.SYSTEM_PROMPT_PATH ?? "prompts/system.md"),
    vocabularyReposDir: path.resolve(e.VOCABULARY_REPOS_DIR ?? path.join(os.homedir(), "Developer", "repos")),
    vocabularyPrAuthors: (e.VOCABULARY_PR_AUTHORS ?? "").split(",").map((a) => a.trim()).filter((a) => /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(a)),
    ollamaHost: e.OLLAMA_HOST.replace(/\/+$/, ""),
    qwenModel: e.QWEN_MODEL,
    qwenThinkingModel: e.QWEN_THINKING_MODEL,
    qwenThinkingLingerMs: e.QWEN_THINKING_LINGER_S * 1000,
    qwenNumCtx: e.QWEN_NUM_CTX,
    qwenKeepAlive: e.QWEN_KEEP_ALIVE,
    qwenPreload: e.QWEN_PRELOAD === "yes",
    voiceContinueMs: e.VOICE_CONTINUE_MINUTES * 60_000,
    qwenMinFreeGb: e.QWEN_MIN_FREE_GB,
    evalJudgeModel: e.EVAL_JUDGE_MODEL,
    claude: {
      bin: e.CLAUDE_BIN,
      model: e.CLAUDE_MODEL,
      builtinTools: e.CLAUDE_BUILTIN_TOOLS.split(",").map((t) => t.trim()).filter(Boolean),
      timeoutMs: e.CLAUDE_TIMEOUT_MS,
      dailyMaxRuns: e.CLAUDE_DAILY_MAX_RUNS,
      dailyMaxUsd: e.CLAUDE_DAILY_MAX_USD,
      perRunMaxUsd: e.CLAUDE_PER_RUN_MAX_USD,
    },
    supabase:
      e.KAGUOS_SUPABASE_URL && e.KAGUOS_SUPABASE_ANON_KEY
        ? { url: e.KAGUOS_SUPABASE_URL.replace(/\/+$/, ""), anonKey: e.KAGUOS_SUPABASE_ANON_KEY }
        : undefined,
  };
}
