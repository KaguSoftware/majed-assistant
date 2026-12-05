import { ingest, type IngestReport } from "./ingest.js";
import { readAppleNotes, type RunScript } from "./sources/apple-notes.js";
import { readCourseFiles, readRepoReadmes } from "./sources/files.js";
import type { ChunkStore, Embedder } from "./types.js";

export interface ReindexConfig {
  courseDirs: string[];
  repoRoots: string[];
}

/** Splits a colon-separated list from an environment variable. */
export function pathList(value: string | undefined): string[] {
  return (value ?? "").split(":").map((s) => s.trim()).filter(Boolean);
}

/** Re-indexes every source. One source failing does not stop the others. */
export async function reindexAll(deps: {
  store: ChunkStore;
  embedder: Embedder;
  config: ReindexConfig;
  runScript?: RunScript;
}): Promise<{ reports: IngestReport[]; errors: string[] }> {
  const reports: IngestReport[] = [];
  const errors: string[] = [];
  const jobs: [string, () => Promise<IngestReport>][] = [
    ["Apple Notes", async () => ingest("apple_notes", await readAppleNotes(deps.runScript), deps)],
    ["course files", async () => ingest("course_file", await readCourseFiles(deps.config.courseDirs), deps)],
    ["repo READMEs", async () => ingest("repo_readme", await readRepoReadmes(deps.config.repoRoots), deps)],
  ];
  for (const [name, job] of jobs) {
    try {
      reports.push(await job());
    } catch (error) {
      errors.push(`${name}: ${error instanceof Error ? error.message : "failed"}`);
    }
  }
  return { reports, errors };
}
