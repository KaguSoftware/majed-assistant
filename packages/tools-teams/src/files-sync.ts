import { mkdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { HostServices } from "@assistant/mcp-server";
import type { ActivityContext, FilesSource, Problem, TeamFile } from "./sources.js";

/** The file types the memory package can read (text, Markdown, PDF). Office files are skipped for now. */
const INDEXABLE = /\.(pdf|txt|md|markdown|rst)$/i;
const MAX_BYTES = 50 * 1024 * 1024;

/** One safe path segment: no separators, no dot-dot, no control characters. */
export function safeSegment(name: string): string {
  const cleaned = name.replace(/[\\/\u0000-\u001f]/g, "_").replace(/^\.+/, "_").trim();
  return cleaned.slice(0, 120) || "_";
}

export interface SyncReport {
  downloaded: number;
  unchanged: number;
  skipped: number;
  problems: Problem[];
}

/**
 * Downloads indexable course files into `dir`, one folder per class and
 * channel. The memory package indexes that folder with its own ingest when
 * `dir` is listed in MEMORY_COURSE_DIRS, so Teams files become searchable in
 * notes without Teams code touching the notes store (and without the ingest
 * treating files from other folders as deleted).
 */
export async function syncCourseFiles(options: {
  files: FilesSource;
  teams: ActivityContext["teams"];
  fetch: HostServices["fetch"];
  dir: string;
}): Promise<SyncReport> {
  const { files, problems } = await options.files.list({}, { teams: options.teams });
  const report: SyncReport = { downloaded: 0, unchanged: 0, skipped: 0, problems: [...problems] };
  for (const file of files) {
    if (!file.downloadUrl || !INDEXABLE.test(file.name) || file.size > MAX_BYTES) {
      report.skipped++;
      continue;
    }
    const folder = join(options.dir, safeSegment(file.team), safeSegment(file.channel));
    const target = join(folder, safeSegment(file.name));
    if (await sameSize(target, file)) {
      report.unchanged++;
      continue;
    }
    try {
      // The download link is a short-lived pre-signed SharePoint URL: no bearer token goes to it.
      const response = await options.fetch(file.downloadUrl, { signal: AbortSignal.timeout(60_000) });
      if (!response.ok) throw new Error(`download failed (${response.status})`);
      const bytes = Buffer.from(await response.arrayBuffer());
      if (bytes.length > MAX_BYTES) throw new Error("file is too large");
      await mkdir(folder, { recursive: true });
      await writeFile(target, bytes);
      report.downloaded++;
    } catch (error) {
      report.problems.push({ part: `${file.team} › ${file.channel}`, message: error instanceof Error ? error.message.slice(0, 200) : "download failed" });
    }
  }
  return report;
}

async function sameSize(path: string, file: TeamFile): Promise<boolean> {
  try {
    return (await stat(path)).size === file.size;
  } catch {
    return false;
  }
}
