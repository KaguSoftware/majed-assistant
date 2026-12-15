import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseBakeoffArgs } from "./cli.ts";
import { collectClips, filterClips, runBakeoff } from "./harness.ts";
import { loadManifest } from "./manifest.ts";
import { clipsDir, DEFAULT_VOCABULARY_FILE, repoRoot, resultsDir } from "./paths.ts";
import { markdownReport } from "./report.ts";
import { allRunners, createRunnerSet } from "./runners/index.ts";
import { installMlxCleanup } from "./runners/mlx-server.ts";
import { loadScript } from "./script.ts";
import { loadVocabulary } from "./vocabulary.ts";

async function main(): Promise<void> {
  const root = repoRoot();
  const known = allRunners({ root }).map((r) => r.id);
  const args = parseBakeoffArgs(process.argv.slice(2), known);
  const dir = args.dir ?? clipsDir();
  const script = await loadScript();
  const clips = filterClips(collectClips(script, await loadManifest(dir), dir), { category: args.category, limit: args.limit });
  if (clips.length === 0) throw new Error(`no recorded clips in ${dir}: run pnpm dictation:record first`);
  const vocabulary = await loadVocabulary(args.vocabulary ?? DEFAULT_VOCABULARY_FILE);
  installMlxCleanup();
  const set = createRunnerSet({ root, ...(args.helper ? { helper: args.helper } : {}), ...(args.whisperModel ? { whisperModel: args.whisperModel } : {}), ...(args.mlxVenv ? { mlxVenv: args.mlxVenv } : {}) });
  const result = await runBakeoff({ runners: set.runners, shutdown: set.shutdown, clips, vocabulary, answerTerms: new Set(script.sentences.flatMap((s) => s.terms)), engines: args.engines, onProgress: (m) => console.error(m) });
  const generatedAt = new Date().toISOString();
  const out = join(resultsDir(root), generatedAt.replace(/[:.]/g, "-"));
  await mkdir(out, { recursive: true });
  const repeatOf = new Map(script.sentences.flatMap((s) => (s.repeatOf ? [[s.id, s.repeatOf] as const] : [])));
  const md = markdownReport(result, { generatedAt, clipCount: clips.length, repeatOf });
  await writeFile(join(out, "rows.json"), JSON.stringify(result.rows, null, 2));
  await writeFile(join(out, "summary.md"), md);
  console.log(md);
  console.log(`Per-clip rows (they contain transcripts, local only): ${out}`);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
