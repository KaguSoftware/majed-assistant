# Dictation bake-off

Scores speech engines on Majed's own voice. He records the script once; the harness runs every clip through every
engine and prints WER, term accuracy and speed.

## Privacy

The recordings are Majed's voice and the per-clip results contain transcripts. Both stay on this Mac:

- clips and manifest: `~/Library/Application Support/habibi/dictation-bakeoff/clips/`. It is outside every checkout
  and worktree, so removing a worktree cannot delete the recordings. `--dir` overrides it.
- results: `evals/dictation-results/<timestamp>/` (gitignored)
- no network calls of ours: engines run as child processes. The Apple runner can make macOS download its own language
  model the first time, which is Apple's download, not ours.
- these clips are test material only. They are never training data. Clips recorded for fine-tuning must live in a
  different folder and never be mixed into this one.

## Commands (from the repo root)

```
pnpm dictation:record -- --probe --device 1   # list microphones, record 2 s to a temp folder (1 = avfoundation index from the list)
pnpm dictation:record                         # walk through the script; run again to resume
pnpm dictation:record -- --retry-skipped
pnpm dictation:bakeoff                        # all available engines over all recorded clips
pnpm dictation:bakeoff -- --engines whisper-turbo,whisper-turbo+prompt --category jargon --limit 12
pnpm dictation:selftest                       # 3 synthesised clips; prints the table and their transcripts
```

Bake-off options: `--engines`, `--category`, `--limit` (a spread across categories), `--vocabulary file.json`,
`--helper path/to/push-to-talk`, `--whisper-model file.bin`, `--dir clips-folder`. Unknown engines and a non-numeric
`--limit` are errors. Env: `WHISPER_CLI`, `WHISPER_MODEL`, `DICTATION_HELPER`, `FFMPEG`.

## Recorder

One sentence at a time. Enter starts, "recording: speak now" appears only once ffmpeg is really capturing (it fails
fast if it exits early; no sound is played through the speakers while the microphone is open), Enter stops, then keep /
redo / skip / play back. The last 0.3 s is trimmed so the keypress is not in the clip, and the trim is in the manifest
with the microphone's name (a resume on a different microphone warns). Ctrl-C, SIGTERM and crashes stop ffmpeg and
delete the partial clip (`*.part.wav`); a lock file keeps a second recorder from starting on the same folder.
Sentences with symbols or paths show how to say them ("lane slash voice").

## The script

`script/script.json`: 66 sentences: 20 short commands, 20 jargon sentences, 10 Arabic, 10 Turkish and 6 `noise`
repeats of earlier sentences (read with the TV on). It holds no private data. `terms` lists the vocabulary that must
come out exactly as written; `accept` lists other spellings that count as right (WER is taken against the best match);
US spellings throughout.

## Vocabulary for the "+" variants

`vocabulary.json` contract: `{ version: 1, generatedAt, terms: [{ term, spoken[], heardAs[], source, priority }] }`.
The schema in `src/vocabulary.ts` is this package's own copy; `packages/voice/src/vocabulary.ts` will replace it.
Without `--vocabulary` the fixed file `script/bakeoff-vocabulary.json` is used: 150 realistic terms (repo names, tools,
people, branches, PR words). Priorities come from the source type alone, as in the live generator (glossary 100, repos
80, people 70, branches 60, PR words 40, ties alphabetical) and never from the script. It is a superset of the script's
terms, which are a minority of it, so the "+" variants are not handed the answers. Every "+" variant gets the same
top 100; each engine then applies its own limit (whisper: `Glossary: a, b, c.` within 120 estimated tokens, most
important last). The report prints per "+" engine how many terms it was given, how many it uses, and how many of the
script's answer terms were among them.

## Engines

`whisper-turbo`, `whisper-turbo+prompt`, `whisper-turbo-auto` (`-l auto`, as the phone path), `apple`, `apple+strings`.
All other engines get the script's language as the hint (the Mac will have one key per language). Apple runs
`push-to-talk --dictate-test clip --locale <lang>` with `--no-vocabulary` or `--vocabulary <shared top 100>`, and the
`text:` line (what the hotkey would send) is scored. A missing language model is shown as unavailable for that language.

## Scoring

- WER: word-level edit distance over normalised words (see `src/normalize.ts`): NFKC, lowercase (Turkish I/i handled),
  Arabic diacritics and tatweel removed, Arabic alef/ta marbuta/alef maqsura folded and digits unified (the strict
  spelling WER is reported beside it), apostrophes deleted, other punctuation turned into spaces, English and Turkish
  number words 0-99 turned into digits. Aggregates are corpus-level: total errors over total reference words.
- Term accuracy: share of the listed terms found exactly as written (case sensitive, on word boundaries: "github"
  misses "GitHub", "PRs" does not hit "PR", "Kagu" is not found in "Kagu-video", "Kagu-OS" is a miss for "Kagu OS").
  The case-insensitive share is beside it, and there "PR's" also counts for "PRs".
- Sentence accuracy: the whole sentence right after normalisation; shown for `short` and overall, plus whether
  "approved" came out exactly.
- Tables: one per language is the headline. The "all" table covers only clips every listed engine completed. Every
  cell has n (clips/words/terms); a warning marker means under 50 words or 5 terms. A column counts errors and empty
  outputs as 100% WER. A paired table shows noise minus clean WER.
- Engines that are not installed (or lack a language) show as `unavailable` with the reason, never as zero. An error on
  one clip is an error row, left out of the scores. Each engine gets one uncounted warm-up clip per language.

## What "seconds" means per engine

- `whisper-*`: whisper-cli's own total time minus model load. A fresh process per clip.
- `apple*`: the helper replays the clip at real time, so the speed cells are n/a.

## Adding an engine

One file in `src/runners/` returning a `Runner` (`id`, `label`, `available()`, `transcribe(clip, {lang, vocabulary})`),
plus one line in `src/runners/index.ts`.
