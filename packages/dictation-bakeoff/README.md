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

## Commands

Run from the repo root of the checkout that has this package (`~/Developer/repos/majed-assistant-worktrees/dictation-bakeoff`
until it is merged). `--help` after `--` works on each.

```
pnpm dictation:record -- --help
pnpm dictation:record -- --probe --device 1
pnpm dictation:record
pnpm dictation:record -- --retry-skipped
pnpm dictation:bakeoff -- --help
pnpm dictation:bakeoff
pnpm dictation:bakeoff -- --engines whisper-turbo,whisper-turbo+prompt --category jargon --limit 12
pnpm dictation:selftest
```

`--probe --device N` lists microphones and records 2 s to a temp folder; N is the avfoundation index from the list.
`--limit` takes a spread across categories. Bake-off options: `--engines`, `--category`, `--limit`, `--vocabulary file.json`,
`--helper path/to/push-to-talk`, `--mlx-venv dir`, `--whisper-model file.bin`, `--dir clips-folder`, `--allow-changed`.
Unknown engines, an empty `--engines`, `--limit 0` and a non-numeric `--limit` are errors. Env: `WHISPER_CLI`,
`WHISPER_MODEL`, `DICTATION_HELPER`, `MLX_AUDIO_VENV`, `FFMPEG`.

## Recorder

The first screen is a checklist (quiet room, the microphone you normally use, the Arabic and Turkish dictation languages
under System Settings > Keyboard > Dictation > Languages if Apple should be scored on them, stop when tired and resume
later) and the expected time, about 30 to 40 minutes for 80 sentences. Each sentence shows its number ("Sentence 12 of
80") and the time left.

Enter starts. "Recording: speak now" appears only once ffmpeg is really capturing; it fails fast if ffmpeg exits early or
gives no audio within 10 s, naming the device. No sound is played through the speakers while the microphone is open.
Enter stops. Then `k` keeps, `r` redoes, `s` skips, `p` or an empty Enter plays the take back and asks again (an empty
Enter never keeps silently). The last 0.15 s is trimmed so the keypress is not in the clip; the trim is in the manifest.

The manifest records, for every kept clip, the exact sentence text it was read from, a hash of that text, the hash of
the whole script, a hash of the accepted spellings (for information only: adding an accepted spelling later does not
block scoring) and the recording date, plus the microphone's name (a resume on a
different microphone warns). If the script changes later, the recorder lists the affected clips and offers them again,
and the bake-off refuses to score them ("re-record or pass --allow-changed").

Ctrl-C, SIGTERM and crashes stop ffmpeg and delete the partial clip (`*.part.wav`). A lock file (the recorder's pid and
its ffmpeg's pid) keeps a second recorder from starting on the same folder; after a crash the next run kills the leftover
ffmpeg, if it is still that ffmpeg, before it clears the partial files.

**Noise sentences ("TV on").** Before the first noise sentence the recorder explains the setup: the same programme
playing the whole time, the same volume (as if chatting over it, not shouting), the same distance (TV or speaker about 2
metres from the microphone), identical for all 6 noise sentences. Sentences with symbols or paths show how to say them
("lane slash voice"), and Vite, Expo, Raycast and the "PR" in the Arabic sentence show a pronunciation hint.

## The script

`script/script.json`: 80 sentences: 20 short commands, 28 jargon sentences (8 with terms that are not in the list), 10
Arabic, 10 Turkish, 6 confusable ordinary-word sentences and 6 `noise` repeats of earlier sentences (read with the TV
on). It holds no private data. `terms` lists the vocabulary that must come out exactly as written; `accept` lists other
spellings that count as right (WER is taken against the accepted reference with the fewest errors): spoken forms ("lane
slash voice", "P R"), compound variants, and the digit and word forms of numbers. US spellings throughout. The script is
frozen like the vocabulary: a test pins its SHA-256.

## Vocabulary for the "+" variants

`vocabulary.json` contract: `{ version: 1, generatedAt, terms: [{ term, spoken[], heardAs[], source, priority }] }`, read
with a schema as strict as the helper's and the brain's (`packages/voice/src/vocabulary.ts` will replace this package's
copy). Without `--vocabulary` the fixed file `script/bakeoff-vocabulary.json` is used: exactly 100 terms, frozen (a test
pins its SHA-256).

**What is in it, on purpose.** The list holds his everyday tool words (his tools glossary: PR, PRs, GitHub, Kagu OS,
Supabase, launchd, Ollama, worktree, Claude Code, pull request and similar), his repo names, his name and two others, a
few branch names and PR words. It is chosen from a general list of what he works with, not from the script, and most of
the script's answer terms are in it because his real list would hold them. So term accuracy for terms an engine was
given flatters the "+" variants. The report shows the cost: 8 jargon sentences use terms that are NOT in the list
(`outOfList`), and 6 `confusable` sentences hold ordinary words that sound like list terms ("cargo", "paddle", "hubby",
"queen", "sequel light", "major").

**One order for every engine.** His own glossary comes first, in this order: Kagu OS, Kagu, PR, PRs, GitHub, pull
request, Claude Code, Supabase, WhatsApp, launchd, worktree, Ollama. This mirrors the live system, where
`prompts/terms.json` (priority 100) ranks before everything else; these are his everyday words by his own description
of his work, not picked from the script. All 12 are nevertheless answer terms in the script, because they are his
everyday words, so accuracy on terms an engine was given flatters the "+" variants; the out-of-list and confusable
sentences are what show the cost. After them the sources take turns (glossary, repo, glossary, person, repo,
glossary, branch, repo, glossary, PR words, repeat) and within a source the terms are ranked by a hash of the term (not
alphabetical, not influenced by the script). The file's priorities fall from 100 to 1 along that order, so every reader
that sorts by priority gets the same order. Only one spelling of each name is in the list ("Kagu", as the script spells
it; a test refuses two terms that differ only by case). Every engine is given the whole file; each uses what its own
limit allows from the front: Apple and Qwen3's hotwords what the helper or tool takes (the helper loads all 100),
whisper what fits its prompt window.

Whisper gets the whole list as `Glossary: ...`, least important first, because whisper.cpp keeps the last 224 tokens of a
prompt that is too long. The window is measured, not estimated: at the start of the run `whisper-cli` is run on a
one-second silent clip with different prompts, and its `prompt time = ... / N runs` line (the prompt's tokens plus 4 start
tokens, saturating at 228) tells which of the most important terms stay inside the window (binary search, about 8 runs,
cached by the prompt's hash). If that line cannot be read, a conservative estimate is used and the report says
"estimate". The report's vocabulary table says "measured", "estimate" or "exact" for every "+" engine, and each row records how many
terms the engine used; `engines.json` lists them. Term accuracy is split per engine into "terms given" and "terms not
given" from that, never from the script's `outOfList` flag.

**False corrections** count, per engine, list terms in the output where no word of the reference shares a stem with any
word of the term (case-insensitive, a 4-letter prefix; short words must match exactly). "pull requests" heard as "pull
request" is a near-miss, not a false correction; "cargo" heard as "KAGU" is one. Reported overall and on the confusable
sentences separately; engines without a list are counted too, as a baseline.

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
  assumes 24000. Its table (marked "language auto-detected") shows time from the speech onset (the clip's first non-silent audio) to the first text, and the lag after the last audio chunk.
- `cohere` does English and Arabic; Turkish is shown as unavailable (it returns nothing).
- The server occasionally answers 500 ("can't open file for writing"); one retry is made, the row is marked and its time is left out of the speed figures.
- The server writes a copy of every upload to `/tmp/<epoch>.<fraction>_<32 hex>.wav` (mode 644). On every stop path the server gets SIGTERM, up to 3 s, then SIGKILL, and then the files with exactly that name, regular, owned by you and written since the run started, are deleted (symlinks are never followed). Each run has its own pid file (`mlx-server.<harness pid>-<start>.json`) in `evals/dictation-results/`, so two runs never share or kill each other's server: a second run starts its own server on another port. A run whose harness is gone (or is no longer a bake-off) is reaped by the next run, and clip copies are swept only when no other run's server is alive, and only files written since the finished run started. A server that dies mid-run shows as errors on the affected clips and the run exits non-zero; it is never shown as unavailable. An interrupted run still has a short window in which a copy exists, so use the bake-off on clips you are happy to have in `/tmp` for a moment.
- The report records the machine's load at the start; stop other heavy work first.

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
  cell has n (clips/words/terms); a warning marker means under 100 words or 5 terms. Term accuracy is split into terms the
  engine was given and was not given, with the false-correction counts beside it. The "failures as 100%" column uses the
  same clips for every engine in a table, so engines are comparable. A column counts errors and empty
  outputs as 100% WER. A paired table shows noise minus clean WER.
- Engines that are not installed (or lack a language) show as `unavailable` with the reason, never as zero. An error on
  one clip is an error row, left out of the scores. Each engine gets one uncounted warm-up clip per language.

## What "seconds" means per engine

- `whisper-*`: whisper-cli's own total time minus model load. A fresh process per clip.
- `apple*`: the helper replays the clip at real time, so the speed cells are n/a.

## Adding an engine

One file in `src/runners/` returning a `Runner` (`id`, `label`, `available()`, `transcribe(clip, {lang, vocabulary})`),
plus one line in `src/runners/index.ts`.
