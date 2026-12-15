import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { loadavg, freemem } from "node:os";
import { parseBakeoffArgs } from "./cli.ts";
import { BAKEOFF_HELP } from "./recorder-text.ts";
import { checkChangedClips, collectClips, filterClips, hasErrors, runBakeoff } from "./harness.ts";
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
  if (args.help) {
    console.log(BAKEOFF_HELP);
    return;
  }
  const dir = args.dir ?? clipsDir();
  const script = await loadScript();
  const clips = filterClips(collectClips(script, await loadManifest(dir), dir), { category: args.category, limit: args.limit });
  const warning = checkChangedClips(clips, args.allowChanged === true);
  if (warning) console.error(`warning: ${warning}`);
  if (clips.length === 0) throw new Error(`no recorded clips in ${dir}: run pnpm dictation:record first`);
  const vocabulary = await loadVocabulary(args.vocabulary ?? DEFAULT_VOCABULARY_FILE);
  console.error("Stop other heavy work now (the brain's model, another bake-off, builds): the timings depend on it.");
  installMlxCleanup();
  const set = createRunnerSet({ root, stateDir: resultsDir(root), ...(args.helper ? { helper: args.helper } : {}), ...(args.whisperModel ? { whisperModel: args.whisperModel } : {}), ...(args.mlxVenv ? { mlxVenv: args.mlxVenv } : {}) });
  const result = await runBakeoff({ runners: set.runners, shutdown: set.shutdown, clips, vocabulary, answerTerms: new Set(script.sentences.flatMap((s) => s.terms)), engines: args.engines, onProgress: (m) => console.error(m) });
  const [l1, l5, l15] = loadavg();
  const load = `load average ${l1!.toFixed(1)} / ${l5!.toFixed(1)} / ${l15!.toFixed(1)}, ${(freemem() / 1024 ** 3).toFixed(1)} GB memory free`;
  const generatedAt = new Date().toISOString();
  const out = join(resultsDir(root), generatedAt.replace(/[:.]/g, "-"));
  await mkdir(out, { recursive: true });
  const repeatOf = new Map(script.sentences.flatMap((s) => (s.repeatOf ? [[s.id, s.repeatOf] as const] : [])));
  const md = markdownReport(result, { generatedAt, clipCount: clips.length, repeatOf, load });
  await writeFile(join(out, "rows.json"), JSON.stringify(result.rows, null, 2));
  await writeFile(join(out, "summary.md"), md);
  await writeFile(join(out, "engines.json"), JSON.stringify(result.engines, null, 2));
  console.log(md);
  if (hasErrors(result.rows)) {
    console.error(`${result.rows.filter((r) => r.error).length} clips failed: see the Errors column. Exiting with an error.`);
    process.exitCode = 1;
  }
  console.log(`Per-clip rows (they contain transcripts, local only): ${out}`);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
