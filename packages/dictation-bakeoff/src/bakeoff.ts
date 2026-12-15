import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { collectClips, filterClips, runBakeoff } from "./harness.ts";
import { loadManifest } from "./manifest.ts";
import { clipsDir, DEFAULT_VOCABULARY_FILE, repoRoot, resultsDir } from "./paths.ts";
import { markdownReport } from "./report.ts";
import { allRunners } from "./runners/index.ts";
import { CategorySchema, loadScript } from "./script.ts";
import { loadVocabulary } from "./vocabulary.ts";

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      engines: { type: "string" },
      category: { type: "string" },
      limit: { type: "string" },
      vocabulary: { type: "string" },
      helper: { type: "string" },
      "apple-strings-flag": { type: "string" },
      "whisper-model": { type: "string" },
      dir: { type: "string" },
    },
  });
  const root = repoRoot();
  const dir = values.dir ?? clipsDir(root);
  const script = await loadScript();
  const clips = filterClips(collectClips(script, await loadManifest(dir), dir), {
    category: values.category ? CategorySchema.parse(values.category) : undefined,
    limit: values.limit ? Number(values.limit) : undefined,
  });
  if (clips.length === 0) throw new Error(`no recorded clips in ${dir}: run pnpm dictation:record first`);
  const vocabulary = await loadVocabulary(values.vocabulary ?? DEFAULT_VOCABULARY_FILE);
  const runners = allRunners({ root, ...(values.helper ? { helper: values.helper } : {}), ...(values["apple-strings-flag"] ? { appleStringsFlag: values["apple-strings-flag"] } : {}), ...(values["whisper-model"] ? { whisperModel: values["whisper-model"] } : {}) });
  const result = await runBakeoff({ runners, clips, vocabulary, engines: values.engines?.split(","), onProgress: (m) => console.error(m) });
  const generatedAt = new Date().toISOString();
  const out = join(resultsDir(root), generatedAt.replace(/[:.]/g, "-"));
  await mkdir(out, { recursive: true });
  const md = markdownReport(result, { generatedAt, clipCount: clips.length });
  await writeFile(join(out, "rows.json"), JSON.stringify(result.rows, null, 2));
  await writeFile(join(out, "summary.md"), md);
  console.log(md);
  console.log(`Per-clip rows (they contain transcripts, local only): ${out}`);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
