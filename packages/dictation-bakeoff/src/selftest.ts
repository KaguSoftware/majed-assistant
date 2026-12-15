import { mkdtemp, readFile, rm } from "node:fs/promises";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { FFMPEG, toWav16k } from "./ffmpeg.ts";
import { runBakeoff, type ScriptedClip } from "./harness.ts";
import { parseBakeoffArgs } from "./cli.ts";
import { DEFAULT_VOCABULARY_FILE, repoRoot, resultsDir } from "./paths.ts";
import { markdownReport } from "./report.ts";
import { SELFTEST_HELP } from "./recorder-text.ts";
import { allRunners, createRunnerSet } from "./runners/index.ts";
import { installMlxCleanup } from "./runners/mlx-server.ts";
import type { Sentence } from "./script.ts";
import { loadVocabulary } from "./vocabulary.ts";
import { wavSeconds } from "./wav.ts";

const run = promisify(execFile);

const SAMPLES: Sentence[] = [
  { id: "s90", lang: "en", category: "short", text: "Open the pull requests.", terms: [] },
  { id: "j90", lang: "en", category: "jargon", text: "Check the GitHub issues for TouchPadel.", terms: ["GitHub", "TouchPadel"] },
  { id: "j91", lang: "en", category: "jargon", text: "Restart the launchd service after you merge the PR.", terms: ["launchd", "PR"] },
];

/** System voices for the other languages, used only when installed. */
const VOICES: { voice: string; sentence: Sentence }[] = [
  { voice: "Majed", sentence: { id: "a90", lang: "ar", category: "arabic", text: "ما هي مواعيدي اليوم؟", terms: [] } },
  { voice: "Yelda", sentence: { id: "t90", lang: "tr", category: "turkish", text: "Bugün takvimimde ne var?", terms: [] } },
];

/**
 * Synthesises three English clips, plus an Arabic and a Turkish one when the Majed and Yelda voices are installed, with `say` and ffmpeg into a temp dir and runs every available runner over them. Prints the
 * table and every transcript (the clips are synthetic, so nothing private), and fails if an available engine returns
 * nothing for a clip.
 */
async function main(): Promise<void> {
  const root = repoRoot();
  const known = allRunners({ root }).map((r) => r.id);
  const args = parseBakeoffArgs(process.argv.slice(2), known);
  if (args.help) {
    console.log(SELFTEST_HELP);
    return;
  }
  const dir = await mkdtemp(join(tmpdir(), "bakeoff-selftest-"));
  // A stopped selftest leaves no synthetic clips behind (they are removed on SIGINT and SIGTERM too).
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      rmSync(dir, { recursive: true, force: true });
      process.exit(130);
    });
  }
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
  try {
    const clips: ScriptedClip[] = [];
    for (const sentence of SAMPLES) {
      const aiff = join(dir, `${sentence.id}.aiff`);
      const wav = join(dir, `${sentence.id}.wav`);
      await run("say", ["-o", aiff, sentence.text]);
      await toWav16k(aiff, wav, FFMPEG);
      clips.push({ id: sentence.id, path: wav, durationSeconds: wavSeconds(await readFile(wav)), sentence });
    }
    const installed = (await run("say", ["-v", "?"])).stdout;
    for (const { voice, sentence } of VOICES) {
      if (!new RegExp(`^${voice}\\s`, "m").test(installed)) {
        console.error(`selftest: voice ${voice} is not installed, skipping the ${sentence.lang} clip`);
        continue;
      }
      const aiff = join(dir, `${sentence.id}.aiff`);
      const wav = join(dir, `${sentence.id}.wav`);
      await run("say", ["-v", voice, "-o", aiff, sentence.text]);
      await toWav16k(aiff, wav, FFMPEG);
      clips.push({ id: sentence.id, path: wav, durationSeconds: wavSeconds(await readFile(wav)), sentence });
    }
    installMlxCleanup();
    const set = createRunnerSet({ root, stateDir: resultsDir(root), ...(args.helper ? { helper: args.helper } : {}), ...(args.mlxVenv ? { mlxVenv: args.mlxVenv } : {}) });
    const result = await runBakeoff({
      runners: set.runners,
      shutdown: set.shutdown,
      clips,
      vocabulary: await loadVocabulary(DEFAULT_VOCABULARY_FILE),
      engines: args.engines,
      onProgress: (m) => console.error(m),
    });
    console.log(markdownReport(result, { generatedAt: new Date().toISOString(), clipCount: clips.length }));
    for (const engine of ["apple+strings"]) console.log(`Helper vocabulary line for ${engine}: ${result.rows.find((r) => r.engine === engine && r.note)?.note ?? "none reported"}`);
    console.log("Transcripts (synthetic clips):");
    for (const r of result.rows) console.log(`  ${r.engine} ${r.clipId}: ${r.error ? `ERROR ${r.error}` : JSON.stringify(r.hypothesis)}  (reference: ${JSON.stringify(r.reference)})`);
    const ran = result.rows.length > 0;
    const empty = result.rows.filter((r) => r.empty || r.error);
    if (!ran) console.error("selftest failed: no engine produced a result");
    if (empty.length) console.error(`selftest failed: ${empty.length} empty or failed results`);
    if (!ran || empty.length) process.exitCode = 1;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
