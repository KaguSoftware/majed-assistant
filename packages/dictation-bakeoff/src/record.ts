import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { execFile } from "node:child_process";
import { discard, installRecordingCleanup, killAllRecordingsNow, listAudioDevices, microphoneInput, startRecording, trimTail, type AudioDevice } from "./ffmpeg.ts";
import { attachInterrupt } from "./interrupt.ts";
import { acquireRecorderLock, type RecorderLock } from "./lock.ts";
import { changedSinceRecording, deviceChanged, loadManifest, nextPending, progress, saveManifest, withEntry } from "./manifest.ts";
import { CHECKLIST, MINUTES_PER_SENTENCE, NOISE_SETUP, RECORD_HELP } from "./recorder-text.ts";
import { clipsDir } from "./paths.ts";
import { acceptHash, loadScript, scriptHash, sentenceHash } from "./script.ts";
import { wavSeconds } from "./wav.ts";

/** Cut from the end of every take: the Enter keypress and the hand moving. */
const TAIL_TRIM_SECONDS = 0.15;
const GREEN = "\u001b[32m";
const RESET = "\u001b[0m";

installRecordingCleanup();
const rl = createInterface({ input: process.stdin, output: process.stdout });
// Raw mode: Ctrl-C reaches readline, not the process group. Stop every ffmpeg before leaving.
let activeLock: RecorderLock | undefined;
attachInterrupt(rl, { after: () => activeLock?.releaseSync() });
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

/** `--probe [--device N]`: list devices and record 2 seconds into a temp folder. N is the avfoundation index shown in the list. */
async function probe(deviceIndex: number | undefined): Promise<void> {
  const devices = await listAudioDevices();
  console.log(devices.length ? devices.map((d) => `[${d.index}] ${d.name}`).join("\n") : "no audio devices found");
  const device = deviceIndex === undefined ? devices[0] : devices.find((d) => d.index === deviceIndex);
  if (!device) throw new Error(deviceIndex === undefined ? "no audio devices" : `no audio device with index ${deviceIndex}`);
  const dir = await mkdtemp(join(tmpdir(), "bakeoff-probe-"));
  try {
    const file = join(dir, "probe.part.wav");
    const rec = startRecording(microphoneInput(device.index), file, { deviceName: device.name });
    await rec.ready;
    await new Promise((r) => setTimeout(r, 2000));
    await rec.stop();
    console.log(`recorded ${wavSeconds(await readFile(file)).toFixed(2)} s from [${device.index}] ${device.name} (${(await stat(file)).size} bytes)`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const { values } = parseArgs({
    args: argv[0] === "--" ? argv.slice(1) : argv,
    options: { help: { type: "boolean" }, probe: { type: "boolean" }, device: { type: "string" }, "retry-skipped": { type: "boolean" }, dir: { type: "string" } },
    strict: true,
  });
  if (values.device !== undefined && !/^\d+$/.test(values.device)) throw new Error("--device must be the avfoundation index from the list, a number");
  if (values.help) {
    console.log(RECORD_HELP);
    return;
  }
  if (values.probe) return probe(values.device === undefined ? undefined : Number(values.device));
  const dir = values.dir ?? clipsDir();
  await mkdir(dir, { recursive: true });
  const lock = await acquireRecorderLock(dir);
  activeLock = lock;
  // The lock is removed on a normal exit; a crash leaves a dead pid (and the ffmpeg pid), which the next run replaces.
  process.on("exit", () => lock.releaseSync());
  const script = await loadScript();
  let manifest = await loadManifest(dir);
  const fileExists = (f: string) => existsSync(join(dir, f));
  console.log(`Clips go to ${dir} (local only, never uploaded, never training data).\n`);
  console.log(CHECKLIST(script.sentences.length));
  const changed = changedSinceRecording(script, manifest);
  if (changed.length) {
    console.log(`\nThese ${changed.length} clips were recorded from a sentence that has since changed, so they will be recorded again:`);
    for (const c of changed) console.log(`  ${c.id}: "${c.was}" is now "${c.now}"`);
  }
  const device = await pickDevice();
  const previous = deviceChanged(manifest, device.name);
  if (previous) console.log(`Warning: earlier clips were recorded with "${previous}"; this one is "${device.name}". Mixing microphones skews the comparison.`);
  manifest = { ...manifest, device: device.name };
  await saveManifest(dir, manifest);
  let noiseExplained = false;
  let sentence = nextPending(script, manifest, { includeSkipped: values["retry-skipped"] === true, fileExists });
  while (sentence) {
    const p = progress(script, manifest);
    const number = script.sentences.findIndex((x) => x.id === sentence!.id) + 1;
    const left = p.total - p.kept - p.skipped;
    console.log(`\nSentence ${number} of ${p.total} (${sentence.lang}, ${sentence.category}); about ${Math.max(1, Math.round(left * MINUTES_PER_SENTENCE))} minutes left`);
    if (sentence.category === "noise" && !noiseExplained) {
      console.log(`\n${NOISE_SETUP}\n`);
      await ask("Press Enter when the TV is set up. ");
      noiseExplained = true;
    }
    console.log(`\n    ${sentence.text}\n`);
    if (sentence.spoken) console.log(`    Say it as: ${sentence.spoken}`);
    if (sentence.pronounce) console.log(`    ${sentence.pronounce}`);
    if (sentence.category === "noise") console.log(`    (TV on, as set up)`);
    console.log("");
    const finalFile = `${sentence.id}.wav`;
    const part = join(dir, `${sentence.id}.part.wav`);
    const cmd = (await ask("Enter to record (s = skip, q = quit): ")).trim().toLowerCase();
    if (cmd === "q") break;
    if (cmd === "s") {
      manifest = withEntry(manifest, { id: sentence.id, status: "skipped", recordedAt: new Date().toISOString() });
      await saveManifest(dir, manifest);
    } else {
      const rec = startRecording(microphoneInput(device.index), part, { deviceName: device.name });
      if (rec.pid !== undefined) await lock.setFfmpegPid(rec.pid);
      try {
        await rec.ready;
      } catch (error) {
        await lock.setFfmpegPid(undefined);
        console.log(`Could not start recording: ${error instanceof Error ? error.message : error}`);
        await discard(part);
        continue;
      }
      // Only now is audio really being captured: anything said earlier would have been cut off.
      console.log(`${GREEN}● RECORDING: speak now${RESET}`);
      await ask("Enter to stop. ");
      await rec.stop();
      await lock.setFfmpegPid(undefined);
      const trimmed = await trimTail(part, TAIL_TRIM_SECONDS);
      const seconds = wavSeconds(await readFile(part));
      console.log(`Recorded ${seconds.toFixed(1)} s (last ${trimmed.toFixed(1)} s trimmed).`);
      let decided = false;
      for (;;) {
        const choice = (await ask("[k]eep, [r]edo, [s]kip, [p]lay back (Enter also plays it back): ")).trim().toLowerCase();
        if (choice === "p" || choice === "") {
          await new Promise<void>((resolve) => execFile("afplay", [part], () => resolve()));
          continue;
        }
        if (choice === "r") {
          await discard(part);
          break;
        }
        if (choice === "k") {
          await rename(part, join(dir, finalFile));
          manifest = withEntry(manifest, { id: sentence.id, status: "kept", file: finalFile, durationSeconds: seconds, trimmedTailSeconds: trimmed, recordedAt: new Date().toISOString(), text: sentence.text, sentenceHash: sentenceHash(sentence), scriptHash: scriptHash(script), acceptHash: acceptHash(sentence) });
          await saveManifest(dir, manifest);
          decided = true;
          break;
        }
        if (choice === "s") {
          await discard(part);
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
  await lock.release();
  const p = progress(script, manifest);
  console.log(`\nDone for now: ${p.kept} kept, ${p.skipped} skipped, of ${p.total}. Run the same command to resume.`);
  rl.close();
}

main().catch((e) => {
  killAllRecordingsNow();
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
