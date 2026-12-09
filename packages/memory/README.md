# Memory

Ingest Apple Notes, course files and repo READMEs into overlapping chunks, embed them with bge-m3 (Ollama, 1024 dims), and search with pgvector plus full-text merged by RRF at k = 60.

**Wave:** 1 · **Model:** Sonnet 5.5 · **Effort:** Medium

**Done when:** Notes questions pass recall@5 in the eval set.

## Tools

| Tool | Kind | What it does |
| --- | --- | --- |
| `memory_search_notes` | Read | Hybrid search. Every result carries a citation like `[Apple Notes: SmartFil proposal]`. Empty results mean "the notes have nothing on this", so the model says so and suggests "ask Claude". Output is marked untrusted, since course files and READMEs hold other people's text. |
| `memory_draft_note` | Write, needs approval | Drafts a new Apple Note. Only an approved draft creates it; title, body and folder reach AppleScript as arguments, never spliced into the script. |

## Setup

1. `sql/0002_note_chunks.sql` is applied to the Kagu OS Supabase project (2026-12-05).
2. `ollama pull bge-m3`
3. In `.env.local`, optionally: `MEMORY_COURSE_DIRS` and `MEMORY_REPO_ROOTS` (colon-separated folders), `OLLAMA_HOST`.
4. Install the nightly job: see `launchd/com.majed.assistant.memory-reindex.plist` (03:00 daily). Run it by hand with `pnpm --filter @assistant/memory run reindex`.
5. `pnpm run doctor` shows three lines for this package: bge-m3, the notes table, Apple Notes access.

## How it works

- `chunk.ts`: ~1200 characters, 200 overlap, cuts at paragraph, line or sentence breaks (Arabic question mark included).
- `ingest.ts`: skips unchanged documents by hash, replaces edited ones, removes deleted ones. An empty Notes app is fine. A source that fails to read (for example a missing folder) leaves its index untouched.
- `rrf.ts` and `sql/0002_note_chunks.sql`: RRF at k = 60. The vector list drops anything under 0.4 cosine similarity (sent by the app, so tunable without a migration). With bge-m3 on the repo docs, answerable questions scored 0.45 to 0.65 and off-topic ones 0.29 to 0.45, so this is a mild filter, not a clean cut; the Wave 3 "I don't know" tuning sets it properly on real notes. The full-text list uses the `simple` config so English, Arabic and Turkish are not stemmed or filtered.
- `memory-store.ts` is the same search in memory, used by the tests and the recall harness.

## Recall@5

`pnpm --filter @assistant/memory run recall` runs the notes questions from `evals/cases/notes.json` against the real index. It needs `evals/ground-truth.local.json` with each `notes.*.source` key set to a source id, title or path (or a list). The fixture test in `src/search.test.ts` covers the logic with fakes. A run with real bge-m3 over the repo's own docs (Turkish, Arabic and English questions) scored recall@5 = 100%; the real score on Majed's notes needs his notes.

## Known limits

- Course files: text, Markdown and PDFs (text layer only; scanned PDFs need OCR, which is not built, and are skipped).
- Replacing a document is delete then insert, not one transaction; a failed insert is repaired by the next re-index.
- Apple Notes has no stable deep link, so citations name the note and its folder rather than linking to it.
