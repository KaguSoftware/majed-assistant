import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { Script, Sentence } from "./script.ts";

export const ClipEntrySchema = z.object({
  id: z.string(),
  status: z.enum(["kept", "skipped"]),
  /** File name inside the clips folder; present when kept. */
  file: z.string().optional(),
  durationSeconds: z.number().nonnegative().optional(),
  recordedAt: z.string(),
});
export type ClipEntry = z.infer<typeof ClipEntrySchema>;

export const ManifestSchema = z.object({
  version: z.literal(1),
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

/** Records or replaces the entry for a clip, keeping manifest order stable. */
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
    return opts.fileExists && entry.file ? !opts.fileExists(entry.file) : false;
  });
}

export function progress(script: Script, manifest: Manifest): { kept: number; skipped: number; total: number } {
  const ids = new Set(script.sentences.map((s) => s.id));
  const mine = manifest.clips.filter((c) => ids.has(c.id));
  return { kept: mine.filter((c) => c.status === "kept").length, skipped: mine.filter((c) => c.status === "skipped").length, total: script.sentences.length };
}
