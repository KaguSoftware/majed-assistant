import { existsSync } from "node:fs";
import { exec as realExec, type Exec } from "./exec.ts";
import type { Availability, Runner } from "./types.ts";

export interface AppleSettings {
  /** The built push-to-talk binary (packages/voice/helper/.build/release/push-to-talk). */
  helper: string;
  /**
   * The flag that hands the helper contextual strings, once it has one (for example "--context-file"). The value
   * passed is a path to a JSON array of strings. Without it the "+strings" variant is unavailable.
   */
  stringsFlag?: string | undefined;
  exec?: Exec;
  exists?: (path: string) => boolean;
  /** Where to write the strings file. */
  tempDir: string;
}

export interface AppleHeard {
  text: string;
  /** Seconds between letting go of the key and the text arriving (the helper replays audio at real time). */
  seconds: number;
}

/**
 * Reads `--dictate-test` output. The helper replays the clip at real time through the old and the new
 * (DictationTranscriber) engines. The text scored is the new engine's whole-recording line:
 *   new engine recording: "text" — verdict
 * falling back to the new engine's live line:
 *   new engine live (0.31s after letting go): "text"
 * Seconds is the live "after letting go" delay when printed, else 0: the helper does not time the whole-recording pass.
 */
export function parseDictateTest(output: string): AppleHeard | undefined {
  const lines = output.split("\n");
  const secondsLine = lines.find((l) => l.startsWith("new engine live ("));
  const seconds = secondsLine ? Number(/\(([\d.]+)s after letting go\)/.exec(secondsLine)?.[1] ?? 0) : 0;
  const whole = lines.find((l) => l.startsWith("new engine recording: "));
  if (whole) {
    const body = whole.slice("new engine recording: ".length);
    if (body.startsWith("nothing")) return { text: "", seconds };
    const m = /^"(.*)" — /.exec(body) ?? /^"(.*)"$/.exec(body);
    if (m) return { text: m[1]!, seconds };
  }
  if (secondsLine) {
    const m = /\): "(.*)"$/.exec(secondsLine);
    if (m) return { text: m[1]!, seconds };
    if (/\): nothing$/.test(secondsLine)) return { text: "", seconds };
  }
  return undefined;
}

/**
 * Apple DictationTranscriber through `push-to-talk --dictate-test clip.wav`. Today the helper has no locale flag
 * (English only here) and no contextual-strings flag. It needs speech recognition permission and macOS 26.
 */
export function appleRunner(settings: AppleSettings, withStrings: boolean): Runner {
  const run = settings.exec ?? realExec;
  const exists = settings.exists ?? existsSync;
  return {
    id: withStrings ? "apple+strings" : "apple",
    label: withStrings ? "Apple DictationTranscriber + contextual strings" : "Apple DictationTranscriber",
    languages: ["en"],
    usesVocabulary: withStrings,
    async available(): Promise<Availability> {
      if (!exists(settings.helper)) return { ok: false, reason: `helper binary not built: ${settings.helper} (run packages/voice/helper/build.sh)` };
      if (withStrings && !settings.stringsFlag) return { ok: false, reason: "push-to-talk --dictate-test has no contextual-strings flag yet" };
      return { ok: true };
    },
    async transcribe(clip, { vocabulary }) {
      const args = ["--dictate-test", clip.path];
      if (withStrings && settings.stringsFlag) {
        const { writeFile } = await import("node:fs/promises");
        const file = `${settings.tempDir}/apple-strings.json`;
        await writeFile(file, JSON.stringify((vocabulary ?? []).slice(0, 100).map((t) => t.term)));
        args.push(settings.stringsFlag, file);
      }
      const { stdout } = await run(settings.helper, args, 120_000);
      const heard = parseDictateTest(stdout);
      if (!heard) throw new Error(`could not find the new engine's text in --dictate-test output:\n${stdout.slice(0, 500)}`);
      return heard;
    },
  };
}
