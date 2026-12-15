# Dictation bake-off

Scores speech engines on Majed's own voice. He records the script once; the harness runs every clip through every
engine and prints WER, term accuracy and speed.

## Privacy

The recordings are Majed's voice and the per-clip results contain transcripts. Both stay on this Mac:

- clips and manifest: `data/dictation-bakeoff/clips/` (under `data/`, gitignored)
- results: `evals/dictation-results/<timestamp>/` (gitignored)
- nothing here makes a network call; engines run as child processes
- these clips are test material only. They are never training data. Clips recorded for fine-tuning must live in a
  different folder and never be mixed into this one.

## Commands (from the repo root)

```
pnpm dictation:record                 # walk through the script; run again to resume
pnpm dictation:record -- --retry-skipped
pnpm dictation:record -- --probe      # list microphones, record 2 s to a temp folder (DEVICE=1 picks a device)
pnpm dictation:bakeoff                # all available engines over all recorded clips
pnpm dictation:bakeoff -- --engines whisper-turbo,whisper-turbo+prompt --category jargon --limit 10
pnpm dictation:selftest               # 3 synthesised clips through the available engines
```

Bake-off options: `--vocabulary file.json`, `--helper path/to/push-to-talk`, `--apple-strings-flag <flag>`,
`--whisper-model file.bin`, `--dir clips-folder`. Env: `WHISPER_CLI`, `WHISPER_MODEL`, `DICTATION_HELPER`, `FFMPEG`.

## The script

`script/script.json`: 66 sentences: 20 short commands, 20 jargon sentences, 10 Arabic, 10 Turkish and 6 `noise`
repeats of earlier sentences (read with the TV on). It holds no private data. `terms` lists the vocabulary that must
come out exactly as written.

## Vocabulary for the "+" variants

`vocabulary.json` contract: `{ version: 1, generatedAt, terms: [{ term, spoken[], heardAs[], source, priority }] }`,
sorted by priority. The schema in `src/vocabulary.ts` is this package's own copy; `packages/voice/src/vocabulary.ts`
will replace it. Without `--vocabulary` the fixed file `script/bakeoff-vocabulary.json` is used: about 100 realistic
terms (all repo names, tools, people). It is a superset of the script's terms, not equal to them (a test checks
both), so the "+" variants are not handed the answers.

## Scoring

- WER: word-level edit distance over normalised words (see `src/normalize.ts`): NFKC, lowercase (Turkish I/i handled:
  I to dotless, dotted capital I to i), Arabic diacritics and tatweel removed (alef/hamza forms are not unified),
  apostrophes deleted, other punctuation turned into spaces. Numbers are left as written: "5" is not "five".
  Aggregates are corpus-level: total errors over total reference words.
- Term accuracy: share of the listed terms found in the output exactly as written (case sensitive, on word
  boundaries: "github" misses "GitHub", "PRs" does not hit "PR"). The case-insensitive share is reported beside it.
- Speed: seconds per clip and real-time factor (processing seconds / audio seconds). Engines that are not installed
  show as `unavailable` with the reason, never as a zero score. An engine that fails its warm-up clip is also shown
  as unavailable; a failure on a later clip is an error row, excluded from scores and counted.
- Each engine gets one uncounted warm-up clip and then runs clip by clip, sequentially.

## What "seconds" means per engine

- `whisper-*`: whisper-cli's own total time minus model load, so a warm engine would look the same. It is a fresh
  process per clip.
- `apple*`: the helper's `--dictate-test` replays the clip at real time, so only the delay after letting go of the
  key is reported. Not comparable to the others' processing time.

## Adding an engine

One file in `src/runners/` returning a `Runner` (`id`, `label`, `available()`, `transcribe(clip, {lang, vocabulary})`),
plus one line in `src/runners/index.ts`.
