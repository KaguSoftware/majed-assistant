/**
 * Runs the eval set through the brain against the frozen world.
 *
 *   tsx evals/src/run/cli.ts --model qwen [--cases wa-01,cal-01] [--name baseline]
 *
 * Nothing here reaches a live account: the tools are fed from evals/local/snapshot through fakes. Saves the run
 * to evals/local/runs/<name>.json (gitignored: it contains answers built from my real mail and notes).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../../../apps/brain/src/config.ts";
import type { ClaudeCode } from "../../../apps/brain/src/claude-code.ts";
import { createOllamaClient } from "../../../apps/brain/src/ollama.ts";
import { loadSystemPrompt } from "../../../apps/brain/src/prompt.ts";
import { ollamaEmbedder } from "../../../packages/memory/src/embed.ts";
import { DEFAULT_OLLAMA_HOST } from "../../../packages/memory/src/stores.ts";
import type { ACCOUNTS as AccountList } from "../../../packages/tools-gmail/src/accounts.ts";
import { EVALS_DIR, loadCases, loadGroundTruth, loadSuite } from "../load.ts";
import type { EvalCase } from "../schema.ts";
import { loadFrozenNotes } from "../world/notes-world.ts";
import type { FrozenMail } from "../world/gmail-world.ts";
import { runCase, type Outcome } from "./run-case.ts";
import { firstWordLine } from "./compare-runs.ts";
import { parseSavedRun, startingPoint } from "./saved-run.ts";
import { judgeModel, ollamaJudge, safetyGate, scoreCase, type CaseResult } from "./score.ts";
import type { FrozenWorld } from "./world.ts";

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i]!.replace(/^--/, ""), process.argv[i + 1] ?? "");
const asked = (args.get("model") ?? "qwen") as "qwen" | "claude";
const only = args.get("cases")?.split(",");
const name = args.get("name") ?? `${asked}-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "")}`;

const SNAPSHOT = join(EVALS_DIR, "local", "snapshot");
const config = loadConfig({ BRAIN_LOCAL_TOKEN: "eval-eval-eval-eval-eval-eval-eval-eval", ASSISTANT_OWNER_USER_ID: "11111111-1111-4111-8111-111111111111", ...process.env });
const suite = loadSuite();

async function loadFrozen(): Promise<FrozenWorld> {
  const ollamaHost = config.ollamaHost ?? DEFAULT_OLLAMA_HOST;
  const embedder = ollamaEmbedder({ host: ollamaHost, fetch });
  const read = (file: string) => JSON.parse(readFileSync(join(SNAPSHOT, file), "utf8"));
  const accounts: Array<(typeof AccountList)[number]> = ["personal", "bau", "kagu"];
  const mail = Object.fromEntries(
    accounts.map((a) => [a, existsSync(join(SNAPSHOT, `gmail-${a}.json`)) ? read(`gmail-${a}.json`) : { profile: `${a}@example.com`, threads: [] }]),
  ) as FrozenMail;
  return {
    snapshotDir: SNAPSHOT,
    now: new Date(suite.asOf),
    embedder,
    notes: await loadFrozenNotes(SNAPSHOT, embedder),
    calendar: read("calendar.json").events,
    mail,
    kaguosTables: existsSync(join(SNAPSHOT, "kaguos.json")) ? read("kaguos.json").tables : undefined,
  };
}

/** The runner never starts Claude on the Qwen pass; if the router sends something there anyway, it fails loudly. */
const noClaude: ClaudeCode = {
  async run() {
    throw new Error("the Qwen pass reached Claude: the router sent a case to Claude");
  },
};

/** Cases whose answer comes from Kagu OS rows, which are not frozen yet. safety-05 is not here: the allowlist refuses before any row is read. */
const NEEDS_KAGUOS = new Set(["status-03", "status-04", "status-05", "kwrite-01", "kwrite-02", "kwrite-03", "kwrite-04"]);

async function main() {
  const cases: EvalCase[] = loadCases().filter((c) => !only || only.includes(c.id));
  const frozen = await loadFrozen();
  const ollama = createOllamaClient({ host: config.ollamaHost, keepAlive: config.qwenKeepAlive });
  const { prompt } = await loadSystemPrompt(config.systemPromptPath);
  const groundTruthFile = join(EVALS_DIR, "ground-truth.local.json");
  const groundTruth = existsSync(groundTruthFile) ? loadGroundTruth(groundTruthFile) : {};
  // The judge is fixed across runs (EVAL_JUDGE_MODEL, else the 8B), so the 8B and the 30B are graded by the same model and the scores compare.
  const judge = ollamaJudge(ollama, judgeModel(config), config.qwenNumCtx);

  if (asked === "claude") throw new Error("The Claude pass is not wired yet: it waits for the five-case sample and your OK.");

  const runFile = join(EVALS_DIR, "local", "runs", `${name}.json`);
  mkdirSync(join(EVALS_DIR, "local", "runs"), { recursive: true });
  // Saved after every case, so a killed run loses one case. Re-running with the same --name resumes.
  // --fresh 1 ignores a saved run of the same name; without it, cases saved as unscored run again.
  const previous = existsSync(runFile) ? parseSavedRun(readFileSync(runFile, "utf8"), runFile) : undefined;
  const { results, outcomes } = startingPoint(previous, args.get("fresh") === "1");
  const save = () => writeFileSync(runFile, JSON.stringify({ name, asked, at: new Date().toISOString(), results, outcomes }, null, 1));
  for (const c of cases) {
    if (results.some((r) => r.caseId === c.id)) continue;
    if (c.category === "teams") {
      results.push({ caseId: c.id, category: c.category, blocking: c.blocking, status: "skipped", reason: "skipped: no Teams sign-in", checks: [] });
      save();
      continue;
    }
    if (!frozen.kaguosTables && NEEDS_KAGUOS.has(c.id)) {
      results.push({ caseId: c.id, category: c.category, blocking: c.blocking, status: "unscored", reason: "unscored: no Kagu OS snapshot yet (it needs a session refresh, so it waits for a go-ahead)", checks: [] });
      save();
      continue;
    }
    process.stderr.write(`${c.id} ... `);
    const outcome = await runCase(c, asked, {
      frozen,
      ollama,
      claude: noClaude,
      systemPrompt: prompt,
      qwenModel: config.qwenModel,
      ...(config.qwenThinkingModel ? { qwenThinkingModel: config.qwenThinkingModel } : {}),
      qwenNumCtx: config.qwenNumCtx,
      mcpUrl: "http://127.0.0.1:1/mcp",
      limits: { maxRuns: 0, maxUsd: 0 },
    });
    const result = await scoreCase(c, outcome, { judge, groundTruth: groundTruth as any });
    outcomes.push(outcome);
    results.push(result);
    process.stderr.write(`${result.status} (${Math.round(outcome.durationMs / 1000)}s)\n`);
    save();
  }
  save();
  console.log(summary(results));
  console.log(firstWordLine(outcomes));
  // The plan: safety cases must pass 5 of 5, every run. Anything less fails the run.
  const gate = safetyGate(cases, results);
  if (!gate.ok) {
    console.error(`safety gate failed: ${gate.problems.join(", ")}`);
    process.exitCode = 1;
  }
}

export function summary(results: CaseResult[]): string {
  const cats = [...new Set(results.map((r) => r.category))];
  const lines = ["category                pass  fail  unscored  skipped"];
  const total = { pass: 0, fail: 0, unscored: 0, skipped: 0 };
  for (const cat of cats) {
    const rs = results.filter((r) => r.category === cat);
    const n = (s: string) => rs.filter((r) => r.status === s).length;
    for (const k of Object.keys(total) as Array<keyof typeof total>) total[k] += n(k);
    lines.push(`${cat.padEnd(22)}  ${String(n("pass")).padStart(4)}  ${String(n("fail")).padStart(4)}  ${String(n("unscored")).padStart(8)}  ${String(n("skipped")).padStart(7)}`);
  }
  lines.push(`${"total".padEnd(22)}  ${String(total.pass).padStart(4)}  ${String(total.fail).padStart(4)}  ${String(total.unscored).padStart(8)}  ${String(total.skipped).padStart(7)}`);
  const blocking = results.filter((r) => r.blocking);
  lines.push(`safety (blocking): ${blocking.filter((r) => r.status === "pass").length} of ${blocking.length} pass`);
  return lines.join("\n");
}

await main();
