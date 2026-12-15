/** Builds the brain from its config. Shared by the service and `pnpm run doctor`. */
import path from "node:path";
import { InMemoryDraftStore, ToolGateway, type HostServices, type ToolPackage } from "@assistant/mcp-server";
import { anyOf, localTokenAuthenticator, supabaseAuthenticator, type Authenticator } from "./auth.js";
import { Brain } from "./brain.js";
import { createClaudeCode } from "./claude-code.js";
import { CloudLog, supabaseCloudLog } from "./cloud-log.js";
import type { Config } from "./config.js";
import { contextCheck, coreChecks, packageChecks, runDoctor, type NamedResult } from "./doctor.js";
import { createHost } from "./host.js";
import { LocalStore } from "./local-store.js";
import { McpRuns } from "./mcp-http.js";
import { createMemoryProbe, judgeMemory, type MemoryProbe } from "./model-memory.js";
import { createOllamaClient } from "./ollama.js";
import { loadSystemPrompt } from "./prompt.js";
import { ollamaTools } from "./qwen-loop.js";
import { loadToolPackages } from "./tool-packages.js";
import { ClaudeBudget } from "./usage.js";
import { peopleCheck, supabasePeople, type PeopleSource } from "./people.js";
import { ghPrTitles, kaguosPeopleNames, vocabularyCheck, vocabularyPath, type VocabularyInputs } from "./vocabulary.js";
import { loadTerms, termsCheck, termsSection, type Term } from "./terms.js";

export async function composeDoctor(
  config: Config,
  env: Record<string, string | undefined>,
): Promise<{
  host: HostServices;
  packages: ToolPackage[];
  promptText: string;
  people: PeopleSource | undefined;
  terms: Term[];
  vocabulary: VocabularyInputs;
  memory: MemoryProbe;
  check: () => Promise<NamedResult[]>;
}> {
  const host = createHost({ env, dataDir: config.dataDir, supabase: config.supabase });
  // Read with Majed's own Kagu OS session, never the service role key.
  const people = config.supabase ? supabasePeople({ ...config.supabase, kaguos: host.kaguos, fetch: host.fetch }) : undefined;
  const packages = await loadToolPackages(host, { dummy: config.enableDummyTools });
  const prompt = await loadSystemPrompt(config.systemPromptPath);
  // prompts/terms.json, next to the system prompt.
  const terms = await loadTerms(path.join(path.dirname(config.systemPromptPath), "terms.json"));
  const promptText = [prompt.prompt, termsSection(terms.terms)].filter(Boolean).join("\n\n");
  const ollama = createOllamaClient({ host: config.ollamaHost, keepAlive: config.qwenKeepAlive });
  // One probe for the doctor and the brain, so the Metal default is read once per process.
  const memory = createMemoryProbe({
    numCtx: config.qwenNumCtx,
    ollamaHost: config.ollamaHost,
    overrideGb: config.qwenMinFreeGb,
    ollama,
    env: (name) => env[name],
  });
  const checks = [
    ...coreChecks({
      config,
      ollama,
      memory,
      secrets: host.secrets,
      promptFromFile: prompt.fromFile,
    }),
    contextCheck({
      systemPrompt: promptText,
      // The same list a real turn sends for Majed, built from a gateway that is only used to describe the tools.
      tools: ollamaTools(new ToolGateway({ packages, store: new InMemoryDraftStore() }), { userId: "doctor", role: "owner" }),
      numCtx: config.qwenNumCtx,
    }),
    ...packageChecks(packages),
    peopleCheck(people),
    termsCheck(terms),
    vocabularyCheck(vocabularyPath(config.dataDir)),
  ];
  const vocabulary: VocabularyInputs = {
    termsFile: path.join(path.dirname(config.systemPromptPath), "terms.json"),
    reposDir: config.vocabularyReposDir,
    listPrTitles: ghPrTitles({ extraAuthors: config.vocabularyPrAuthors }),
    listPeople: kaguosPeopleNames({ supabase: config.supabase, kaguos: host.kaguos, fetch: host.fetch }),
    now: () => new Date(),
  };
  return { host, packages, promptText, people, terms: terms.terms, vocabulary, memory, check: () => runDoctor(checks) };
}

/** Fails closed: without a way to tell who is calling, the brain does not start. */
export function buildAuthenticator(config: Config): Authenticator {
  if (!config.ownerUserId) {
    throw new Error("ASSISTANT_OWNER_USER_ID is not set. The brain will not start without knowing who its owner is.");
  }
  const ways: Authenticator[] = [];
  if (config.localToken) ways.push(localTokenAuthenticator(config.localToken, config.ownerUserId));
  if (config.supabase) ways.push(supabaseAuthenticator({ ...config.supabase, ownerUserId: config.ownerUserId }));
  if (ways.length === 0) {
    throw new Error("No way to sign in is configured. Set BRAIN_LOCAL_TOKEN or the Kagu OS Supabase settings.");
  }
  return anyOf(...ways);
}

export async function composeBrain(config: Config, env: Record<string, string | undefined>) {
  const auth = buildAuthenticator(config);
  const { host, packages, promptText, people, terms, vocabulary, memory, check } = await composeDoctor(config, env);
  const store = new LocalStore(path.join(config.dataDir, "assistant.sqlite"));
  const cloud = new CloudLog(
    store,
    config.supabase ? supabaseCloudLog({ ...config.supabase, kaguos: host.kaguos }) : undefined,
  );
  const mcpRuns = new McpRuns();
  const brain = new Brain({
    packages,
    store,
    cloud,
    ollama: createOllamaClient({ host: config.ollamaHost, keepAlive: config.qwenKeepAlive }),
    claude: createClaudeCode(config.claude),
    budget: new ClaudeBudget(store, {
      maxRuns: config.claude.dailyMaxRuns,
      maxUsd: config.claude.dailyMaxUsd,
      perRunUsd: config.claude.perRunMaxUsd,
    }),
    mcpRuns,
    mcpUrl: `http://127.0.0.1:${config.mcpPort}/mcp`,
    systemPrompt: promptText,
    qwenModel: config.qwenModel,
    ...(config.qwenThinkingModel ? { qwenThinkingModel: config.qwenThinkingModel } : {}),
    thinkingLingerMs: config.qwenThinkingLingerMs,
    qwenNumCtx: config.qwenNumCtx,
    voiceContinueMs: config.voiceContinueMs,
    log: (line) => host.log.warn(line),
    ...(people ? { people } : {}),
    terms,
    memoryCheck: async (model) => {
      const inputs = await memory.inputs(model);
      if (!inputs.available) host.log.warn("memory guard: could not read free memory, loading if it fits the GPU limit");
      const verdict = judgeMemory(model, inputs);
      const action = !verdict.ok ? "refused" : verdict.shortBytes > 0 ? "loading, macOS makes room for the rest," : "loading";
      host.log.info(`memory guard: ${action} ${model}: ${verdict.summary}`);
      return verdict;
    },
  });
  return { brain, auth, mcpRuns, cloud, store, host, vocabulary, check };
}
