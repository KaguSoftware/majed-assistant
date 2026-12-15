import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { execFile } from "node:child_process";
import { listAudioDevices, startRecording, type AudioDevice } from "./ffmpeg.ts";
import { loadManifest, nextPending, progress, saveManifest, withEntry } from "./manifest.ts";
import { clipsDir, repoRoot } from "./paths.ts";
import { loadScript, NOISE_INSTRUCTION } from "./script.ts";
import { wavSeconds } from "./wav.ts";

const MIC_WARMUP_MS = 1200;
const rl = createInterface({ input: process.stdin, output: process.stdout });
const ask = (q: string) => rl.question(q);

async function pickDevice(): Promise<AudioDevice> {
  const devices = await listAudioDevices();
  if (devices.length === 0) throw new Error("ffmpeg lists no audio input devices (is the microphone permission given to this terminal?)");
  console.log("\nInput devices:");
  for (const d of devices) console.log(`  [${d.index}] ${d.name}`);
  for (;;) {
    const answer = (await ask("Pick a device number: ")).trim();
    const chosen = devices.find((d) => String(d.index) === answer);
    if (chosen) return chosen;
    console.log("Not in the list.");
  }
}

/** `--probe`: list devices and record 2 seconds into a temp folder, to check ffmpeg and the microphone permission. */
async function probe(): Promise<void> {
  const devices = await listAudioDevices();
  console.log(devices.length ? devices.map((d) => `[${d.index}] ${d.name}`).join("\n") : "no audio devices found");
  const device = devices[Number(process.env.DEVICE ?? 0)] ?? devices[0];
  if (!device) process.exit(1);
  const dir = await mkdtemp(join(tmpdir(), "bakeoff-probe-"));
  try {
    const file = join(dir, "probe.wav");
    const rec = startRecording(device.index, file);
    await new Promise((r) => setTimeout(r, 2000));
    await rec.stop();
    const bytes = await readFile(file);
    console.log(`recorded ${wavSeconds(bytes).toFixed(2)} s from [${device.index}] ${device.name} (${(await stat(file)).size} bytes)`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: { probe: { type: "boolean" }, "retry-skipped": { type: "boolean" }, dir: { type: "string" } },
  });
  if (values.probe) return probe();
  const dir = values.dir ?? clipsDir(repoRoot());
  await mkdir(dir, { recursive: true });
  const script = await loadScript();
  let manifest = await loadManifest(dir);
  const fileExists = (f: string) => existsSync(join(dir, f));
  console.log(`Clips go to ${dir} (local only, never uploaded, never training data).`);
  const device = await pickDevice();
  let sentence = nextPending(script, manifest, { includeSkipped: values["retry-skipped"] === true, fileExists });
  while (sentence) {
    const p = progress(script, manifest);
    console.log(`\n[${p.kept + p.skipped + 1}/${p.total}] (${sentence.lang}, ${sentence.category})`);
    console.log(`\n    ${sentence.text}\n`);
    if (sentence.category === "noise") console.log(`    ${NOISE_INSTRUCTION}\n`);
    const file = `${sentence.id}.wav`;
    const out = join(dir, file);
    const cmd = (await ask("Enter to record (s = skip, q = quit): ")).trim().toLowerCase();
    if (cmd === "q") break;
    if (cmd === "s") {
      manifest = withEntry(manifest, { id: sentence.id, status: "skipped", recordedAt: new Date().toISOString() });
      await saveManifest(dir, manifest);
    } else {
      const rec = startRecording(device.index, out);
      // ffmpeg needs about a second to open the microphone: anything said before the sound would be cut off.
      await new Promise((r) => setTimeout(r, MIC_WARMUP_MS));
      execFile("afplay", ["/System/Library/Sounds/Pop.aiff"], () => {});
      await ask("Recording (speak now). Enter to stop. ");
      await rec.stop();
      const seconds = wavSeconds(await readFile(out));
      console.log(`Recorded ${seconds.toFixed(1)} s.`);
      let decided = false;
      for (;;) {
        const choice = (await ask("[k]eep, [r]edo, [s]kip, [p]lay back: ")).trim().toLowerCase();
        if (choice === "p") {
          await new Promise<void>((resolve) => execFile("afplay", [out], () => resolve()));
          continue;
        }
        if (choice === "r") break;
        if (choice === "k" || choice === "") {
          manifest = withEntry(manifest, { id: sentence.id, status: "kept", file, durationSeconds: seconds, recordedAt: new Date().toISOString() });
          await saveManifest(dir, manifest);
          decided = true;
          break;
        }
        if (choice === "s") {
          await rm(out, { force: true });
          manifest = withEntry(manifest, { id: sentence.id, status: "skipped", recordedAt: new Date().toISOString() });
          await saveManifest(dir, manifest);
          decided = true;
          break;
        }
      }
      if (!decided) continue; // redo: same sentence again
    }
    sentence = nextPending(script, manifest, { includeSkipped: values["retry-skipped"] === true, fileExists });
  }
  const p = progress(script, manifest);
  console.log(`\nDone for now: ${p.kept} kept, ${p.skipped} skipped, of ${p.total}. Run the same command to resume.`);
  rl.close();
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
