import { NOISE_INSTRUCTION } from "./script.ts";

export const MINUTES_PER_SENTENCE = 0.45;

/** What "TV on" means, shown before the first noise sentence. */
export const NOISE_SETUP = `${NOISE_INSTRUCTION}

"TV on" means the same background for ALL the noise sentences, so the clean and noisy takes can be compared:
  - the same programme: for example one news channel, or the same video, playing the whole time
  - the same volume: loud enough that you can follow it, as if you were chatting over it (not shouting)
  - the same distance: the TV or speaker about 2 metres from the microphone, you speaking at your normal distance
Set it up now, then do all the noise sentences in a row without changing anything.`;

export const CHECKLIST = (total: number) => `Before you start (about ${Math.round(total * MINUTES_PER_SENTENCE)} minutes for ${total} sentences):
  [ ] a quiet room: no TV, no fan, no one talking (the noise sentences come later and say when)
  [ ] the microphone you normally dictate with (you pick it from the list next)
  [ ] to score Apple on Arabic and Turkish, install those dictation languages first:
      System Settings > Keyboard > Dictation > Languages (the exact path can differ a little by macOS version)
  [ ] you can stop whenever you are tired: press q at a prompt, and run the same command later to resume`;

export const RECORD_HELP = `pnpm dictation:record [-- options]

Walks through the script one sentence at a time and records each as a 16 kHz mono WAV.
Clips go to ~/Library/Application Support/habibi/dictation-bakeoff/clips/ and never leave this Mac.

  --retry-skipped   come back to the sentences you skipped
  --dir <folder>    use another clips folder
  --probe           list microphones and record 2 s to a temp folder (checks ffmpeg and the permission)
  --device <n>      with --probe: the avfoundation index shown in the list
  --help            this text

At each sentence: Enter records, Enter stops. Then k keeps, r redoes, s skips, p or an empty Enter plays it back.
q quits; run the command again to resume where you stopped.`;

export const BAKEOFF_HELP = `pnpm dictation:bakeoff [-- options]

Runs every available engine over every recorded clip and writes the results to evals/dictation-results/<time>/
(that folder is gitignored: it holds transcripts of your voice).

  --engines a,b       only these engines (unknown names are an error)
  --category <name>   short, jargon, arabic, turkish, noise or confusable
  --limit <n>         at most n clips, spread across the categories
  --vocabulary <file> another vocabulary.json (default: the frozen bake-off list)
  --helper <path>     the push-to-talk binary for the Apple engines
  --mlx-venv <dir>    the mlx-audio Python environment
  --whisper-model <f> the whisper.cpp model file
  --dir <folder>      another clips folder
  --allow-changed     score clips whose sentence changed since they were recorded (default: refuse)
  --help              this text

Stop other heavy work first (the brain's model, another bake-off): the timings depend on it.`;

export const SELFTEST_HELP = `pnpm dictation:selftest [-- options]

Makes 3 English clips (plus Arabic and Turkish ones if the Majed and Yelda voices are installed) with say and ffmpeg,
runs every available engine over them and prints the table and the transcripts. Needs no recordings.

  --engines a,b   only these engines
  --helper <path> the push-to-talk binary for the Apple engines
  --mlx-venv <dir> the mlx-audio Python environment
  --help          this text`;
