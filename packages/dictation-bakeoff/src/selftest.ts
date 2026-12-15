import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { FFMPEG, toWav16k } from "./ffmpeg.ts";
import { runBakeoff, type ScriptedClip } from "./harness.ts";
import { DEFAULT_VOCABULARY_FILE, repoRoot } from "./paths.ts";
import { markdownReport } from "./report.ts";
import { allRunners } from "./runners/index.ts";
import type { Sentence } from "./script.ts";
import { loadVocabulary } from "./vocabulary.ts";
import { wavSeconds } from "./wav.ts";
import { readFile } from "node:fs/promises";

const run = promisify(execFile);

const SAMPLES: Sentence[] = [
  { id: "s90", lang: "en", category: "short", text: "Open the pull requests.", terms: [] },
  { id: "j90", lang: "en", category: "jargon", text: "Check the GitHub issues for TouchPadel.", terms: ["GitHub", "TouchPadel"] },
  { id: "j91", lang: "en", category: "jargon", text: "Restart the launchd service after you merge the PR.", terms: ["launchd", "PR"] },
];

/** Synthesises three clips with `say` and ffmpeg into a temp dir and runs every available runner over them. */
async function main(): Promise<void> {
  const { values } = parseArgs({ options: { engines: { type: "string" }, helper: { type: "string" } } });
  const dir = await mkdtemp(join(tmpdir(), "bakeoff-selftest-"));
  try {
    await mkdir(dir, { recursive: true });
    const clips: ScriptedClip[] = [];
    for (const sentence of SAMPLES) {
      const aiff = join(dir, `${sentence.id}.aiff`);
      const wav = join(dir, `${sentence.id}.wav`);
      await run("say", ["-o", aiff, sentence.text]);
      await toWav16k(aiff, wav, FFMPEG);
      clips.push({ id: sentence.id, path: wav, durationSeconds: wavSeconds(await readFile(wav)), sentence });
    }
    const root = repoRoot();
    const result = await runBakeoff({
      runners: allRunners({ root, ...(values.helper ? { helper: values.helper } : {}) }),
      clips,
      vocabulary: await loadVocabulary(DEFAULT_VOCABULARY_FILE),
      engines: values.engines?.split(","),
      onProgress: (m) => console.error(m),
    });
    console.log(markdownReport(result, { generatedAt: new Date().toISOString(), clipCount: clips.length }));
    if (!result.engines.some((e) => e.availability.ok)) process.exitCode = 1;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
