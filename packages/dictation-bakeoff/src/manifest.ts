import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { sentenceHash, type Script, type Sentence } from "./script.ts";

export const ClipEntrySchema = z.object({
  id: z.string(),
  status: z.enum(["kept", "skipped"]),
  /** File name inside the clips folder; present when kept. */
  file: z.string().optional(),
  durationSeconds: z.number().nonnegative().optional(),
  /** Seconds cut from the end so the Enter keypress is not in the clip. */
  trimmedTailSeconds: z.number().nonnegative().optional(),
  recordedAt: z.string(),
  /** Kept clips: the exact sentence text the take was read from, a hash of it with its accepted spellings, and a hash of the whole script then. */
  text: z.string().optional(),
  sentenceHash: z.string().optional(),
  scriptHash: z.string().optional(),
  /** For information: the accepted spellings at recording time. Changing them does not invalidate the take. */
  acceptHash: z.string().optional(),
}).superRefine((entry, ctx) => {
  if (entry.status === "kept" && !(entry.file && entry.text !== undefined && entry.sentenceHash && entry.scriptHash)) {
    ctx.addIssue({ code: "custom", message: `${entry.id}: a kept clip needs its file, text, sentenceHash and scriptHash` });
  }
});
export type ClipEntry = z.infer<typeof ClipEntrySchema>;

export const ManifestSchema = z.object({
  version: z.literal(1),
  /** Name of the microphone the clips were recorded with. */
  device: z.string().optional(),
  clips: z.array(ClipEntrySchema),
});
export type Manifest = z.infer<typeof ManifestSchema>;

export const emptyManifest = (): Manifest => ({ version: 1, clips: [] });

export async function loadManifest(dir: string): Promise<Manifest> {
  try {
    return ManifestSchema.parse(JSON.parse(await readFile(join(dir, "manifest.json"), "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyManifest();
    throw error;
  }
}

export async function saveManifest(dir: string, manifest: Manifest): Promise<void> {
  await mkdir(dir, { recursive: true });
  const target = join(dir, "manifest.json");
  const temp = `${target}.tmp`;
  await writeFile(temp, JSON.stringify(ManifestSchema.parse(manifest), null, 2));
  await rename(temp, target);
}

/** Records or replaces the entry for a clip; a replaced entry moves to the end. Script order comes from the script, not the manifest. */
export function withEntry(manifest: Manifest, entry: ClipEntry): Manifest {
  const rest = manifest.clips.filter((c) => c.id !== entry.id);
  return { ...manifest, clips: [...rest, entry] };
}

/**
 * Where to resume: the first sentence, in script order, without a manifest entry. Skipped sentences count as done
 * unless `includeSkipped`. A kept entry whose file is missing counts as not done.
 */
export function nextPending(script: Script, manifest: Manifest, opts: { includeSkipped?: boolean; fileExists?: (file: string) => boolean } = {}): Sentence | undefined {
  const byId = new Map(manifest.clips.map((c) => [c.id, c]));
  return script.sentences.find((s) => {
    const entry = byId.get(s.id);
    if (!entry) return true;
    if (entry.status === "skipped") return opts.includeSkipped === true;
    if (entry.sentenceHash !== sentenceHash(s)) return true;
    return opts.fileExists && entry.file ? !opts.fileExists(entry.file) : false;
  });
}

/** Kept clips whose sentence (text or accepted spellings) is not what the take was read from any more. */
export function changedSinceRecording(script: Script, manifest: Manifest): { id: string; was: string; now: string }[] {
  const byId = new Map(script.sentences.map((s) => [s.id, s]));
  return manifest.clips.flatMap((c) => {
    const s = byId.get(c.id);
    return c.status === "kept" && s && c.sentenceHash !== sentenceHash(s) ? [{ id: c.id, was: c.text ?? "(unknown)", now: s.text }] : [];
  });
}

export function progress(script: Script, manifest: Manifest): { kept: number; skipped: number; total: number } {
  const ids = new Set(script.sentences.map((s) => s.id));
  const mine = manifest.clips.filter((c) => ids.has(c.id));
  return { kept: mine.filter((c) => c.status === "kept").length, skipped: mine.filter((c) => c.status === "skipped").length, total: script.sentences.length };
}

/** The microphone the manifest was recorded with, when it differs from `name` (so a resume can warn); undefined otherwise. */
export function deviceChanged(manifest: Manifest, name: string): string | undefined {
  return manifest.device !== undefined && manifest.device !== name && manifest.clips.length > 0 ? manifest.device : undefined;
}
