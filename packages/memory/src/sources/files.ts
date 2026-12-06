import { readdir, readFile, stat } from "node:fs/promises";
import { basename, extname, join, relative } from "node:path";
import { readPdfFile } from "./pdf.js";
import type { SourceDoc, SourceKind } from "../types.js";

const TEXT_EXTENSIONS = new Set([".md", ".markdown", ".txt", ".rst", ".pdf"]);
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", ".next", "vendor", ".venv", "target"]);
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_PDF_BYTES = 50 * 1024 * 1024;

/** A configured folder that cannot be read is an error, so a missing drive never wipes the index. */
async function* walk(dir: string, depth: number): AsyncGenerator<string> {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const e of entries) {
    if (e.name.startsWith(".") && e.isDirectory()) continue;
    const full = join(dir, e.name);
    if (e.isDirectory()) {
      if (depth > 0 && !SKIP_DIRS.has(e.name) && !e.name.endsWith("-worktrees")) yield* walk(full, depth - 1);
    } else if (e.isFile()) yield full;
  }
}

async function toDoc(kind: SourceKind, root: string, path: string): Promise<SourceDoc | undefined> {
  const info = await stat(path);
  const isPdf = extname(path).toLowerCase() === ".pdf";
  if (info.size > (isPdf ? MAX_PDF_BYTES : MAX_BYTES)) return undefined;
  let text: string;
  try {
    text = isPdf ? await readPdfFile(path) : await readFile(path, "utf8");
  } catch (error) {
    // One broken or encrypted PDF must not stop the rest of the folder.
    if (isPdf) return undefined;
    throw error;
  }
  if (!text.trim()) return undefined;
  return { kind, sourceId: path, title: relative(root, path) || basename(path), url: `file://${path}`, text };
}

/** Course files: notes, text files and PDFs in the given folders. PDFs are read for their text layer; scanned PDFs without one are skipped. */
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
