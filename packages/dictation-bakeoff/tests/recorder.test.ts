import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { microphoneInput, parseAudioDevices, recordArgs } from "../src/ffmpeg.ts";
import { emptyManifest, loadManifest, nextPending, progress, saveManifest, withEntry } from "../src/manifest.ts";
import { parseScript, scriptHash, sentenceHash } from "../src/script.ts";
import { wavSeconds } from "../src/wav.ts";

const script = parseScript({
  version: 1,
  sentences: ["s01", "s02", "s03"].map((id) => ({ id, lang: "en", category: "short", text: id, terms: [] })),
});
const at = "2026-12-15T10:00:00.000Z";
/** A kept entry the way the recorder writes it: with the text and hashes it was read from. */
const kept = (id: string, extra: Record<string, unknown> = {}) => {
  const sentence = script.sentences.find((x) => x.id === id)!;
  return { id, status: "kept" as const, file: `${id}.wav`, durationSeconds: 1, recordedAt: at, text: sentence.text, sentenceHash: sentenceHash(sentence), scriptHash: scriptHash(script), ...extra };
};

describe("recorder resume", () => {
  it("resume: starts at the first sentence when nothing is recorded", () => {
    expect(nextPending(script, emptyManifest())?.id).toBe("s01");
  });
  it("resume: continues after the kept and skipped sentences", () => {
    let m = withEntry(emptyManifest(), kept("s01", { durationSeconds: 1 }));
    m = withEntry(m, { id: "s02", status: "skipped", recordedAt: at });
    expect(nextPending(script, m)?.id).toBe("s03");
    expect(nextPending(script, m, { includeSkipped: true })?.id).toBe("s02");
  });
  it("resume: a kept entry whose wav is missing is recorded again", () => {
    const m = withEntry(emptyManifest(), kept("s01", { durationSeconds: 1 }));
    expect(nextPending(script, m, { fileExists: () => false })?.id).toBe("s01");
    expect(nextPending(script, m, { fileExists: () => true })?.id).toBe("s02");
  });
  it("resume: redoing a clip replaces its entry instead of adding a second", () => {
    let m = withEntry(emptyManifest(), kept("s01", { durationSeconds: 1 }));
    m = withEntry(m, kept("s01", { durationSeconds: 2 }));
    expect(m.clips).toHaveLength(1);
    expect(progress(script, m)).toEqual({ kept: 1, skipped: 0, total: 3 });
  });
  it("manifest: round-trips through disk and a missing file is an empty manifest", async () => {
    const dir = await mkdtemp(join(tmpdir(), "manifest-"));
    try {
      expect(await loadManifest(dir)).toEqual(emptyManifest());
      const m = withEntry(emptyManifest(), { id: "s01", status: "skipped", recordedAt: at });
      await saveManifest(dir, m);
      expect(await loadManifest(dir)).toEqual(m);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("ffmpeg helpers", () => {
  const listing = `[AVFoundation indev @ 0x1] AVFoundation video devices:
[AVFoundation indev @ 0x1] [0] FaceTime HD Camera
[AVFoundation indev @ 0x1] AVFoundation audio devices:
[AVFoundation indev @ 0x1] [0] iPhone Microphone
[AVFoundation indev @ 0x1] [1] MacBook Pro Microphone`;
  it("device list: reads only the audio devices, not the cameras", () => {
    expect(parseAudioDevices(listing)).toEqual([
      { index: 0, name: "iPhone Microphone" },
      { index: 1, name: "MacBook Pro Microphone" },
    ]);
  });
  it("record args: 16 kHz mono 16-bit WAV from the chosen avfoundation device, as argv", () => {
    const args = recordArgs(microphoneInput(1), "/x/s01.wav");
    expect(args).toEqual(expect.arrayContaining(["-f", "avfoundation", "-i", ":1", "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le"]));
    expect(args.at(-1)).toBe("/x/s01.wav");
  });
  it("wav: reads seconds from a 16 kHz mono 16-bit header with an extra chunk", () => {
    const data = 32000 * 2; // two seconds
    const buf = Buffer.alloc(12 + 8 + 16 + 8 + 4 + 8 + data);
    buf.write("RIFF", 0);
    buf.write("WAVE", 8);
    buf.write("fmt ", 12);
    buf.writeUInt32LE(16, 16);
    buf.writeUInt32LE(32000, 28);
    buf.write("LIST", 36);
    buf.writeUInt32LE(4, 40);
    buf.write("data", 48);
    buf.writeUInt32LE(data, 52);
    expect(wavSeconds(buf)).toBe(2);
  });
});
