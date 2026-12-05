import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import type { SourceDoc } from "../types.js";

const exec = promisify(execFile);

/** Runs a JXA script with arguments and returns stdout. Replaced in tests. */
export type RunScript = (script: string, args: string[]) => Promise<string>;

export const osascript: RunScript = async (script, args) =>
  (await exec("/usr/bin/osascript", ["-l", "JavaScript", "-e", script, ...args], { timeout: 120_000, maxBuffer: 256 * 1024 * 1024 })).stdout;

const READ_SCRIPT = `
function run() {
  const Notes = Application('Notes');
  const out = [];
  for (const n of Notes.notes()) {
    if (n.passwordProtected()) continue;
    out.push({ id: n.id(), title: n.name(), text: n.plaintext(), folder: n.container().name() });
  }
  return JSON.stringify(out);
}`;

const NotesSchema = z.array(z.object({ id: z.string(), title: z.string(), text: z.string(), folder: z.string() }));

/** Every readable note. An empty Notes app gives an empty list. Password-protected notes are skipped. */
export async function readAppleNotes(run: RunScript = osascript): Promise<SourceDoc[]> {
  const raw = (await run(READ_SCRIPT, [])).trim();
  if (!raw) return [];
  return NotesSchema.parse(JSON.parse(raw))
    .filter((n) => n.text.trim().length > 0)
    .map((n) => ({
      kind: "apple_notes" as const,
      sourceId: n.id,
      title: n.folder && n.folder !== "Notes" ? `${n.folder} / ${n.title || "Untitled"}` : n.title || "Untitled",
      text: n.text,
    }));
}

// Title, body and folder arrive as arguments, never spliced into the script.
const CREATE_SCRIPT = `
function run(argv) {
  const [title, body, folderName] = argv;
  const Notes = Application('Notes');
  const html = '<div><h1>' + esc(title) + '</h1></div>' + body.split('\\n').map(l => '<div>' + (esc(l) || '<br>') + '</div>').join('');
  function esc(s) { return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
  let target = Notes.defaultAccount();
  if (folderName) {
    const found = Notes.folders.whose({ name: folderName })();
    if (found.length) target = found[0];
  }
  const note = Notes.Note({ name: title, body: html });
  target.notes.push(note);
  return note.id();
}`;

export async function createAppleNote(note: { title: string; body: string; folder?: string | undefined }, run: RunScript = osascript): Promise<string> {
  return (await run(CREATE_SCRIPT, [note.title, note.body, note.folder ?? ""])).trim();
}

export async function countAppleNotes(run: RunScript = osascript): Promise<number> {
  return Number((await run("function run(){ return String(Application('Notes').notes().length); }", [])).trim());
}
