import { readdir, readFile, stat } from "node:fs/promises";
import { basename, extname, join, relative } from "node:path";
import type { SourceDoc, SourceKind } from "../types.js";

const TEXT_EXTENSIONS = new Set([".md", ".markdown", ".txt", ".rst"]);
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", ".next", "vendor", ".venv", "target"]);
const MAX_BYTES = 2 * 1024 * 1024;

/** A configured folder that cannot be read is an error, so a missing drive never wipes the index. */
async function* walk(dir: string, depth: number): AsyncGenerator<string> {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const e of entries) {
    if (e.name.startsWith(".") && e.isDirectory()) continue;
    const full = join(dir, e.name);
    if (e.isDirectory()) {
      if (depth > 0 && !SKIP_DIRS.has(e.name)) yield* walk(full, depth - 1);
    } else if (e.isFile()) yield full;
  }
}

async function toDoc(kind: SourceKind, root: string, path: string): Promise<SourceDoc | undefined> {
  const info = await stat(path);
  if (info.size > MAX_BYTES) return undefined;
  const text = await readFile(path, "utf8");
  if (!text.trim()) return undefined;
  return { kind, sourceId: path, title: relative(root, path) || basename(path), url: `file://${path}`, text };
}

/** Course files: notes and text files in the given folders. (PDF text extraction is not included yet.) */
export async function readCourseFiles(dirs: string[]): Promise<SourceDoc[]> {
  const docs: SourceDoc[] = [];
  for (const dir of dirs) {
    for await (const path of walk(dir, 6)) {
      if (!TEXT_EXTENSIONS.has(extname(path).toLowerCase())) continue;
      const doc = await toDoc("course_file", dir, path);
      if (doc) docs.push(doc);
    }
  }
  return docs;
}

/** README files in the repos under the given folders, up to three levels deep. */
export async function readRepoReadmes(roots: string[]): Promise<SourceDoc[]> {
  const docs: SourceDoc[] = [];
  for (const root of roots) {
    for await (const path of walk(root, 3)) {
      if (!/^readme(\.(md|markdown|txt|rst))?$/i.test(basename(path))) continue;
      const doc = await toDoc("repo_readme", root, path);
      if (doc) docs.push(doc);
    }
  }
  return docs;
}
