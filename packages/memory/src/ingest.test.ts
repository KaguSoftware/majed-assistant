import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ingest } from "./ingest.js";
import { MemoryChunkStore } from "./memory-store.js";
import { reindexAll } from "./reindex.js";
import { readAppleNotes } from "./sources/apple-notes.js";
import { readCourseFiles, readRepoReadmes } from "./sources/files.js";
import { fakeEmbedder } from "./test-helpers.js";
import type { SourceDoc } from "./types.js";

const note = (id: string, text: string): SourceDoc => ({ kind: "apple_notes", sourceId: id, title: `Note ${id}`, text });
const deps = () => ({ store: new MemoryChunkStore(), embedder: fakeEmbedder });

describe("ingest", () => {
  it("ingest: an empty notes set is fine and stores nothing", async () => {
    const d = deps();
    const report = await ingest("apple_notes", [], d);
    expect(report).toMatchObject({ added: 0, updated: 0, removed: 0, chunks: 0 });
    expect(d.store.rows.size).toBe(0);
  });

  it("ingest: a single short note becomes one chunk", async () => {
    const d = deps();
    await ingest("apple_notes", [note("1", "Buy milk")], d);
    expect(d.store.rows.size).toBe(1);
  });

  it("ingest: an unchanged note is skipped on the second run", async () => {
    const d = deps();
    await ingest("apple_notes", [note("1", "Buy milk")], d);
    const second = await ingest("apple_notes", [note("1", "Buy milk")], d);
    expect(second).toMatchObject({ unchanged: 1, added: 0, updated: 0 });
  });

  it("ingest: an edited note replaces its old chunks", async () => {
    const d = deps();
    await ingest("apple_notes", [note("1", "Buy milk")], d);
    const report = await ingest("apple_notes", [note("1", "Buy oat milk")], d);
    expect(report.updated).toBe(1);
    expect([...d.store.rows.values()].map((r) => r.content)).toEqual(["Buy oat milk"]);
  });

  it("ingest: a note edited down to nothing has its old chunks removed from the index", async () => {
    const d = deps();
    await ingest("apple_notes", [note("1", "Buy milk"), note("2", "Call Parsa")], d);
    const report = await ingest("apple_notes", [note("1", " \n\u0000\n "), note("2", "Call Parsa")], d);
    expect(report.removed).toBe(1);
    expect([...d.store.rows.values()].map((r) => r.content)).toEqual(["Call Parsa"]);
    expect((await d.store.listSources("apple_notes")).has("1")).toBe(false);
  });

  it("ingest: a deleted note is removed from the index", async () => {
    const d = deps();
    await ingest("apple_notes", [note("1", "a"), note("2", "b")], d);
    const report = await ingest("apple_notes", [note("1", "a")], d);
    expect(report.removed).toBe(1);
    expect((await d.store.listSources("apple_notes")).has("2")).toBe(false);
  });

  it("ingest: refuses a document of the wrong kind", async () => {
    await expect(ingest("course_file", [note("1", "x")], deps())).rejects.toThrow();
  });
});

describe("sources", () => {
  it("apple notes reader: an empty Notes app gives no documents", async () => {
    expect(await readAppleNotes(async () => "[]")).toEqual([]);
    expect(await readAppleNotes(async () => "")).toEqual([]);
  });

  it("apple notes reader: skips blank notes and prefixes the folder", async () => {
    const json = JSON.stringify([
      { id: "x1", title: "Plan", text: "Do it", folder: "Work" },
      { id: "x2", title: "Empty", text: "  ", folder: "Notes" },
    ]);
    const docs = await readAppleNotes(async () => json);
    expect(docs).toHaveLength(1);
    expect(docs[0]!.title).toBe("Work / Plan");
  });

  it("apple notes reader: rejects malformed output instead of indexing it", async () => {
    await expect(readAppleNotes(async () => '[{"id":1}]')).rejects.toThrow();
  });

  it("file readers: course files and repo READMEs are found, node_modules is skipped", async () => {
    const root = await mkdtemp(join(tmpdir(), "memory-test-"));
    try {
      await mkdir(join(root, "course"), { recursive: true });
      await mkdir(join(root, "repos", "app", "node_modules", "dep"), { recursive: true });
      await writeFile(join(root, "course", "week1.md"), "Lecture one covers sorting.");
      await writeFile(join(root, "course", "image.png"), "binary");
      await writeFile(join(root, "repos", "app", "README.md"), "# App\nIt books courts.");
      await writeFile(join(root, "repos", "app", "node_modules", "dep", "README.md"), "ignore me");
      expect((await readCourseFiles([join(root, "course")])).map((d) => d.title)).toEqual(["week1.md"]);
      const readmes = await readRepoReadmes([join(root, "repos")]);
      expect(readmes).toHaveLength(1);
      expect(readmes[0]!.text).toContain("books courts");
    } finally {
      await rm(root, { recursive: true });
    }
  });

  it("reindex: a missing course folder is reported and does not wipe the index or stop other sources", async () => {
    const d = deps();
    await ingest("course_file", [{ kind: "course_file", sourceId: "/c/a.md", title: "a.md", text: "keep me" }], d);
    const { reports, errors } = await reindexAll({
      ...d,
      config: { courseDirs: ["/definitely/not/here"], repoRoots: [] },
      runScript: async () => "[]",
    });
    expect(errors.join()).toContain("course files");
    expect(reports.map((r) => r.kind)).toEqual(["apple_notes", "repo_readme"]);
    expect((await d.store.listSources("course_file")).size).toBe(1);
  });
});
