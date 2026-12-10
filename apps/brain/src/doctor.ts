/** `pnpm run doctor`: each live dependency, one line each. */
import { execFile } from "node:child_process";
import { access, constants, mkdir } from "node:fs/promises";
import { promisify } from "node:util";
import { DoctorResultSchema, type DoctorCheck, type DoctorResult, type ToolPackage } from "@assistant/mcp-server";
import { z } from "zod";
import type { Config } from "./config.js";
import { KAGUOS_REFRESH_TOKEN, type Secrets } from "./host.js";
import type { OllamaClient } from "./ollama.js";
import { createMemoryProbe, judgeMemory, modelMemoryGb, parseKeepAlive, type MemoryProbe } from "./model-memory.js";
import { OllamaError } from "./ollama.js";
import { hasNoThinking } from "./qwen-loop.js";

const exec = promisify(execFile);

export interface NamedResult extends DoctorResult {
  name: string;
}

export interface DoctorDeps {
  config: Config;
  ollama: OllamaClient;
  secrets: Secrets;
  fetch?: typeof fetch;
  /** Runs a command and returns its stdout. Replaced in tests. */
  run?: (bin: string, args: string[]) => Promise<string>;
  /** Reads available memory, the model's needs and the GPU limit. Replaced in tests. */
  memory?: MemoryProbe;
  promptFromFile: boolean;
  nodeVersion?: string;
}

const ok = (detail: string): DoctorResult => ({ status: "ok", detail });
const fail = (detail: string, fix: string): DoctorResult => ({ status: "fail", detail, fix });
const skip = (detail: string, fix?: string): DoctorResult => ({ status: "skip", detail, ...(fix ? { fix } : {}) });

/**
 * A rough token count from a character count. On 6 Dec 2026 the real prompt and
 * tool list measured 3.9 characters per token on qwen3:8b; 3.5 leaves a margin.
 */
export const estimateTokens = (chars: number): number => Math.ceil(chars / 3.5);

/** Tokens kept free for the conversation, tool results and the answer. */
export const CONTEXT_RESERVE_TOKENS = 3000;

/**
 * Fails when the system prompt and the tool list no longer fit Qwen's context
 * window with room to spare. Ollama does not report this: it silently cuts the
 * start of the prompt, so the model loses the system prompt and the first
 * tools, and re-reads what is left on every turn.
 */
export function contextCheck(input: { systemPrompt: string; tools: readonly unknown[]; numCtx: number }): DoctorCheck {
  return {
    name: "qwen context",
    async run() {
      const prompt = estimateTokens(input.systemPrompt.length + JSON.stringify(input.tools).length);
      const needed = prompt + CONTEXT_RESERVE_TOKENS;
      return needed <= input.numCtx
        ? ok(`the prompt and ${input.tools.length} tools take about ${prompt} of ${input.numCtx} tokens`)
        : fail(
            `the prompt and ${input.tools.length} tools take about ${prompt} tokens, too many for a context of ${input.numCtx}; Ollama cuts the prompt and the model loses tools`,
            `set QWEN_NUM_CTX to at least ${Math.ceil(needed / 1024) * 1024} in .env.local, or shorten tool descriptions`,
          );
    },
  };
}

/** The foundation's own checks. Each tool package adds its own through `doctor`. */
export function coreChecks(deps: DoctorDeps): DoctorCheck[] {
  const { config } = deps;
  const doFetch = deps.fetch ?? fetch;
  const run = deps.run ?? (async (bin, args) => (await exec(bin, args, { timeout: 15_000 })).stdout);

  return [
    {
      name: "node",
      async run() {
        const version = deps.nodeVersion ?? process.versions.node;
        const [major = 0, minor = 0] = version.split(".").map(Number);
        return major > 22 || (major === 22 && minor >= 13)
          ? ok(`v${version}`)
          : fail(`v${version} is too old`, "install Node 22.13 or newer");
      },
    },
    {
      name: "brain auth",
      async run() {
        if (!config.ownerUserId) {
          return fail("ASSISTANT_OWNER_USER_ID is not set", "run: pnpm run login");
        }
        if (!config.localToken && !config.supabase) {
          return fail(
            "no way to sign in: neither BRAIN_LOCAL_TOKEN nor the Kagu OS Supabase settings are set",
            "set BRAIN_LOCAL_TOKEN (openssl rand -hex 32) in .env.local",
          );
        }
        const ways = [config.localToken ? "local token" : "", config.supabase ? "Kagu OS login" : ""].filter(Boolean);
        return ok(`accepts: ${ways.join(", ")}`);
      },
    },
    {
      name: "local data",
      async run() {
        try {
          await mkdir(config.dataDir, { recursive: true });
          await access(config.dataDir, constants.W_OK);
          return ok(`${config.dataDir} is writable`);
        } catch {
          return fail(`${config.dataDir} is not writable`, "check BRAIN_DATA_DIR and its permissions");
        }
      },
    },
    {
      name: "system prompt",
      async run() {
        return deps.promptFromFile
          ? ok(config.systemPromptPath)
          : skip("no prompts/system.md yet; using the built-in prompt", "finish the system prompt lane");
      },
    },
    {
      name: "ollama",
      async run() {
        try {
          const models = await deps.ollama.listModels();
          const wanted = config.qwenModel;
          const found = models.some((m) => m === wanted || m === `${wanted}:latest`);
          return found
            ? ok(`running, ${wanted} is pulled`)
            : fail(`running, but ${wanted} is not pulled`, `run: ollama pull ${wanted}`);
        } catch (error) {
          return fail(
            error instanceof OllamaError ? error.message : "could not read Ollama's model list",
            "install Ollama from ollama.com and start it",
          );
        }
      },
    },
    {
      name: "qwen thinking model",
      async run() {
        const thinking = config.qwenThinkingModel;
        if (!thinking) return skip("off: every question stays on QWEN_MODEL");
        if (!hasNoThinking(config.qwenModel)) return skip(`not used: ${config.qwenModel} can think on its own`);
        try {
          const models = await deps.ollama.listModels();
          return models.some((m) => m === thinking || m === `${thinking}:latest`)
            ? ok(`${thinking} is pulled; it answers sums, date math and free-slot questions`)
            : fail(`${thinking} is not pulled, so sums, date math and free-slot questions would fail`, `run: ollama pull ${thinking}, or set QWEN_THINKING_MODEL=off`);
        } catch {
          return skip("Ollama's model list could not be read; see the ollama line");
        }
      },
    },
    {
      name: "qwen memory",
      async run() {
        const model = config.qwenModel;
        // A loaded model's memory is not free any more, so ask first; the check never loads the model itself.
        const loaded = (await deps.ollama.loadedModels().catch(() => [])).some((m) => m === model || m === `${model}:latest`);
        if (loaded) return ok(`${model} is in memory now`);
        const probe =
          deps.memory ??
          createMemoryProbe({ numCtx: config.qwenNumCtx, ollamaHost: config.ollamaHost, overrideGb: config.qwenMinFreeGb, ollama: deps.ollama, env: (n) => process.env[n] });
        const inputs = await probe.inputs(model);
        const verdict = judgeMemory(model, inputs);
        // Over the GPU limit is a failure: closing apps cannot fix it, and the brain refuses the load. Short memory is
        // only a warning: the brain loads anyway and macOS makes room, so the first answer can be slower.
        if (!verdict.ok) return fail(verdict.summary, "use a smaller model or a lower QWEN_NUM_CTX in .env.local");
        if (!inputs.available) return skip(`${verdict.summary}; loads without a memory check`);
        return verdict.shortBytes > 0
          ? skip(verdict.summary, "it still loads; the first answer may be slower while macOS frees memory")
          : ok(verdict.summary);
      },
    },
    {
      name: "qwen keep-alive",
      async run() {
        const seconds = parseKeepAlive(config.qwenKeepAlive);
        if (seconds === undefined) return fail(`QWEN_KEEP_ALIVE "${config.qwenKeepAlive}" is not a duration`, 'set it like "5m" in .env.local');
        // -1: kept loaded until "offload now", on purpose (10 Dec). The memory check before each load still applies.
        if (seconds === Infinity) return ok('stays loaded until you say "offload now"');
        // A big model held for hours by a timer is 18 GB that Claude Code agents cannot use.
        if (modelMemoryGb(config.qwenModel) >= 20 && seconds > 30 * 60) {
          return fail(
            `${config.qwenModel} stays in memory for ${config.qwenKeepAlive} after each answer`,
            'set QWEN_KEEP_ALIVE to "-1" (loaded until "offload now") or "5m" in .env.local',
          );
        }
        return ok(`stays loaded ${config.qwenKeepAlive} after the last answer`);
      },
    },
    {
      name: "claude code",
      async run() {
        try {
          const version = (await run(config.claude.bin, ["--version"])).trim();
          const status = z
            .object({ loggedIn: z.boolean() })
            .safeParse(JSON.parse(await run(config.claude.bin, ["auth", "status"])));
          if (!status.success) return fail(`${version}: could not read the sign-in status`, "run: claude auth status");
          return status.data.loggedIn ? ok(`${version}, signed in`) : fail(`${version}, not signed in`, "run: claude auth login");
        } catch {
          return fail(`"${config.claude.bin}" did not run`, "install Claude Code and sign in");
        }
      },
    },
    {
      name: "supabase",
      async run() {
        if (!config.supabase) {
          return skip("not configured; logs wait in the local outbox", "set KAGUOS_SUPABASE_URL and KAGUOS_SUPABASE_ANON_KEY");
        }
        try {
          const response = await doFetch(`${config.supabase.url}/auth/v1/health`, {
            headers: { apikey: config.supabase.anonKey },
            signal: AbortSignal.timeout(10_000),
          });
          return response.ok ? ok("reachable") : fail(`returned ${response.status}`, "check the Supabase URL and anon key");
        } catch {
          return fail("not reachable", "check the network and KAGUOS_SUPABASE_URL");
        }
      },
    },
    {
      name: "kagu os session",
      async run() {
        if (!config.supabase) return skip("Supabase is not configured");
        return (await deps.secrets.get(KAGUOS_REFRESH_TOKEN))
          ? ok("a session is saved in the Keychain")
          : fail("no session in the Keychain", "run: pnpm run login");
      },
    },
  ];
}

export function packageChecks(packages: readonly ToolPackage[]): DoctorCheck[] {
  return packages.flatMap((pkg) => (pkg.doctor ?? []).map((check) => ({ name: `${pkg.name}: ${check.name}`, run: () => check.run() })));
}

/** Runs every check. A check that throws or returns the wrong shape is a failure, not a crash. */
export async function runDoctor(checks: readonly DoctorCheck[]): Promise<NamedResult[]> {
  return Promise.all(
    checks.map(async (check): Promise<NamedResult> => {
      try {
        const result = DoctorResultSchema.safeParse(await check.run());
        return result.success
          ? { name: check.name, ...result.data }
          : { name: check.name, status: "fail", detail: "the check returned an invalid result" };
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        return { name: check.name, status: "fail", detail: `the check crashed: ${reason}`.slice(0, 300) };
      }
    }),
  );
}

export function formatDoctor(results: readonly NamedResult[]): string {
  const width = Math.max(...results.map((r) => r.name.length), 0);
  return results
    .map((r) => {
      const label = r.status === "ok" ? "OK  " : r.status === "fail" ? "FAIL" : "SKIP";
      const fix = r.status !== "ok" && r.fix ? `  ->  ${r.fix}` : "";
      return `${label}  ${r.name.padEnd(width)}  ${r.detail}${fix}`;
    })
    .join("\n");
}
