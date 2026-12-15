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
fast if it exits early or gives no audio within 10 s, naming the device; no sound is played through the speakers while the microphone is open), Enter stops, then keep /
redo / skip / play back. The last 0.15 s is trimmed (0.15 s) so the keypress is not in the clip, and the trim is in the manifest
with the microphone's name (a resume on a different microphone warns). Ctrl-C, SIGTERM and crashes stop ffmpeg and
delete the partial clip (`*.part.wav`); a lock file (the recorder's pid and its ffmpeg's pid) keeps a second recorder from starting on the same folder; after a
crash the next run kills the leftover ffmpeg, if it is still that ffmpeg, before it clears the partial files.
Sentences with symbols or paths show how to say them ("lane slash voice").

## The script

`script/script.json`: 80 sentences: 20 short commands, 28 jargon sentences (8 with out-of-list terms), 10 Arabic, 10 Turkish,
6 confusable ordinary-word sentences and 6 `noise` repeats of earlier sentences (read with the TV on). It holds no private data. `terms` lists the vocabulary that must
come out exactly as written; `accept` lists other spellings that count as right (WER is taken against the accepted
reference with the fewest errors): spoken forms ("lane slash voice", "P R"), compound variants, and the digit and word
forms of numbers;
US spellings throughout.

## Vocabulary for the "+" variants

`vocabulary.json` contract: `{ version: 1, generatedAt, terms: [{ term, spoken[], heardAs[], source, priority }] }`.
The schema in `src/vocabulary.ts` is this package's own copy; `packages/voice/src/vocabulary.ts` will replace it.
Without `--vocabulary` the fixed file `script/bakeoff-vocabulary.json` is used: 150 realistic terms (repo names, tools,
people, branches, PR words). The file is frozen: a test pins its SHA-256, so changing it after recording starts is a
visible change.

**One order for every engine.** Priorities come from the source type alone, as in the live generator (glossary 100,
repos 80, people 70, branches 60, PR words 40). Within a source the terms have no importance of their own, so they are
ranked by a hash of the term (not alphabetical, not influenced by the script). The sources then take turns
(glossary, repo, glossary, person, repo, glossary, branch, repo, glossary, PR words, repeat), so any prefix of the list is a
mix. Each engine takes as many as its own limit allows from the front of that same order: Apple and Qwen3's hotwords the
first 100; whisper as many as fit its 120-estimated-token glossary (`Glossary: a, b, c.`), written least important first
so whisper.cpp, which keeps the tail of a long prompt, keeps the most important.

**What this does and does not prove.** Most of the script's answer terms are in the list, because his real list would
hold them (his repos, tools and people). So in-list term accuracy flatters the "+" variants. Two things show the cost:
8 jargon sentences use terms deliberately NOT in the list (`outOfList`; reported as "out of list" term accuracy), and
6 `confusable` sentences hold ordinary words that sound like list terms ("cargo", "paddle", "launched", "queen", "get a
hub", "super base"). "False corrections" counts, per engine, list terms in the output that are not in the reference:
ordinary words wrongly turned into a list term. Engines without a list are counted too, as a baseline.

## Engines

`whisper-turbo`, `whisper-turbo+prompt`, `whisper-turbo-auto` (`-l auto`, as the phone path), `apple`, `apple+strings`,
`qwen3-asr`, `qwen3-asr+vocab`, `qwen3-asr+vocab-prompt`, `nemotron`, `nemotron-stream`, `cohere`.
All other engines get the script's language as the hint (the Mac will have one key per language). Apple runs
`push-to-talk --dictate-test clip --locale <lang>` with `--no-vocabulary` or `--vocabulary <shared top 100>`, and the
`text:` line (what the hotkey would send) is scored. A missing language model is shown as unavailable for that language.

**MLX engines** run through mlx-audio as an outside tool (no Python code of ours). The environment is a setting:
`--mlx-venv` or `MLX_AUDIO_VENV`, default `~/.local/share/habibi-speech/venv`. A missing command or a model that is not
already in the Hugging Face cache makes the engine `unavailable`; nothing is ever downloaded (`HF_HUB_OFFLINE=1` is
always set) and everything binds to 127.0.0.1 only.

- One `mlx_audio.server` is started on a spare port for `qwen3-asr`, `nemotron`, `nemotron-stream` and `cohere`
  (`--realtime-transcription-delay-ms 320`). It loads each model on that model's first request, so the per-language
  warm-up clip absorbs the load. It is stopped at the end, on errors, on Ctrl-C and on SIGTERM (exit handlers kill it
  synchronously). Speeds are warm-server request times.
- `qwen3-asr+vocab` (`--gen-kwargs {"hotwords":[...]}`) and `qwen3-asr+vocab-prompt` (`{"system_prompt":"a, b, ..."}`)
  use the cold command line, because the server cannot pass vocabulary to Qwen3 (`--context` is silently ignored). They get the shared
  top 100, with each term cleaned (control characters out, 60 characters at most) and passed as one JSON argv element.
  Their seconds include loading the model each time (cold CLI): the speed cells are n/a.
- `nemotron` gets the language code. `nemotron-stream` uses the realtime WebSocket: audio paced at real time in 100 ms
  chunks, manual commit only, 320 ms delay, language auto-detected (the endpoint cannot take one; its Arabic and Turkish
  rows are shown as they come out). The sample rate is declared with `session.update` (16000); without it the server
  assumes 24000. Its table shows time to first text and the lag after the last audio chunk.
- `cohere` does English and Arabic; Turkish is shown as unavailable (it returns nothing).
- The server occasionally answers 500 ("can't open file for writing"); one retry is made.

## Scoring

- WER: word-level edit distance over normalised words (see `src/normalize.ts`): NFKC, lowercase (Turkish I/i handled),
  Arabic diacritics and tatweel removed, Arabic alef/ta marbuta/alef maqsura folded and digits unified (the strict
  spelling WER is reported beside it), apostrophes deleted, other punctuation turned into spaces, English and Turkish
  Number words are NOT folded into digits (folding "on", "altı" or "yedi" would also fold ordinary words); sentences
  where a number may come out either way list both forms in `accept`. Aggregates are corpus-level: total errors over total reference words.
- Term accuracy: share of the listed terms found exactly as written (case sensitive, on word boundaries: "github"
  misses "GitHub", "PRs" does not hit "PR", "Kagu" is not found in "Kagu-video", "Kagu-OS" is a miss for "Kagu OS").
  The case-insensitive share is beside it, and there "PR's" also counts for "PRs".
- Sentence accuracy: the whole sentence right after normalisation; shown for `short` and overall, plus whether
  "approved" came out exactly.
- Tables: one per language is the headline. The "all" table covers only clips every listed engine completed. Every
  cell has n (clips/words/terms); a warning marker means under 100 words or 5 terms. Term accuracy is split into in-list and
  out-of-list, with the false-correction count beside it. A column counts errors and empty
  outputs as 100% WER. A paired table shows noise minus clean WER.
- Engines that are not installed (or lack a language) show as `unavailable` with the reason, never as zero. An error on
  one clip is an error row, left out of the scores. Each engine gets one uncounted warm-up clip per language.

## What "seconds" means per engine

- `whisper-*`: whisper-cli's own total time minus model load. A fresh process per clip.
- `apple*`: the helper replays the clip at real time, so the speed cells are n/a.

## Adding an engine

One file in `src/runners/` returning a `Runner` (`id`, `label`, `available()`, `transcribe(clip, {lang, vocabulary})`),
plus one line in `src/runners/index.ts`.
