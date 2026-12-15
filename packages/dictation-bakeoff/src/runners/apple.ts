import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ExecError, exec as realExec, type Exec } from "./exec.ts";
import { UnavailableError, type Availability, type Runner } from "./types.ts";

export interface AppleSettings {
  /** The built push-to-talk binary (packages/voice/helper/.build/release/push-to-talk). */
  helper: string;
  exec?: Exec;
  exists?: (path: string) => boolean;
  /** Where the temporary vocabulary file goes; each run makes its own folder and deletes it. */
  tempDir?: string;
}

export type AppleHeard = { kind: "text"; text: string; seconds: number } | { kind: "missing"; reason: string };

/**
 * Reads `push-to-talk --dictate-test` output (the version with --locale and --vocabulary). What is scored is the
 * `text:` line, the text the hotkey would send. When the outcome is "asked to say it again" nothing would be sent: empty.
 * Seconds come from the pass that produced the text: the live pass's "after letting go" delay when the live text is
 * what was used; when only the whole-recording pass had text, that pass is not timed and the seconds are 0.
 * Either way the helper replays the clip at real time, so the number is not a processing time.
 */
export function parseDictateTest(output: string): AppleHeard | undefined {
  const lines = output.split("\n");
  const outcome = lines.find((l) => l.startsWith("outcome: "))?.slice("outcome: ".length);
  if (outcome === undefined) return undefined;
  if (outcome.startsWith("not on this Mac")) {
    const m = /the ([\w-]+) model is not installed/.exec(output);
    return { kind: "missing", reason: m ? `${m[1]} model not installed` : "not on this Mac" };
  }
  const live = lines.map((l) => /^(?:new|old) engine live \(([\d.]+)s after letting go\): "(.*)"$/.exec(l)).find((m) => m);
  if (outcome.startsWith("asked to say it again")) return { kind: "text", text: "", seconds: live ? Number(live[1]) : 0 };
  const text = lines.map((l) => /^text: "(.*)"$/.exec(l)).find((m) => m)?.[1];
  if (text === undefined) return undefined;
  return { kind: "text", text, seconds: live && live[2] === text ? Number(live[1]) : 0 };
}

/**
 * Apple DictationTranscriber through `push-to-talk --dictate-test clip.wav --locale <lang>`. `apple` passes
 * --no-vocabulary; `apple+strings` passes --vocabulary with a file of the shared list in the vocabulary.json format.
 * Needs macOS 26 and the language's model; a missing model is reported as unavailable for that language.
 */
export function appleRunner(settings: AppleSettings, withStrings: boolean): Runner {
  const run = settings.exec ?? realExec;
  const exists = settings.exists ?? existsSync;
  return {
    id: withStrings ? "apple+strings" : "apple",
    label: withStrings ? "Apple DictationTranscriber + vocabulary" : "Apple DictationTranscriber",
    usesVocabulary: withStrings,
    speedComparable: false,
    async available(): Promise<Availability> {
      return exists(settings.helper) ? { ok: true } : { ok: false, reason: `helper binary not built: ${settings.helper} (swift build -c release in packages/voice/helper)` };
    },
    async transcribe(clip, { lang, vocabulary }) {
      const args = ["--dictate-test", clip.path, "--locale", lang];
      let dir: string | undefined;
      try {
        if (withStrings) {
          dir = await mkdtemp(join(settings.tempDir ?? tmpdir(), "bakeoff-apple-"));
          const file = join(dir, "vocabulary.json");
          await writeFile(file, JSON.stringify({ version: 1, generatedAt: new Date().toISOString(), terms: vocabulary ?? [] }));
          args.push("--vocabulary", file);
        } else args.push("--no-vocabulary");
        let stdout: string;
        try {
          stdout = (await run(settings.helper, args, 130_000)).stdout;
        } catch (error) {
          if (!(error instanceof ExecError)) throw error;
          stdout = error.stdout;
          if (!parseDictateTest(stdout)) throw new Error(/gave up after 120s/.test(stdout) ? "the helper gave up after 120 s" : `the helper failed (exit ${error.code}; ${stdout.length} chars on stdout, ${error.stderr.length} on stderr)`);
        }
        const heard = parseDictateTest(stdout);
        if (!heard) throw new Error(`no outcome line in the helper's output (${stdout.length} chars)`);
        if (heard.kind === "missing") throw new UnavailableError(heard.reason);
        const line = stdout.split("\n").find((l) => l.startsWith("vocabulary "));
        // A "+" run that did not get its list must never be scored, and a plain run must really have had none.
        if (withStrings && !(line && /\(--vocabulary\): [1-9]\d* terms$/.test(line))) throw new Error(`the helper did not load the vocabulary: ${line ?? "no vocabulary line in its output"}`);
        if (!withStrings && line !== "vocabulary off (--no-vocabulary)") throw new Error(`the helper's vocabulary was not off: ${line ?? "no vocabulary line in its output"}`);
        return { text: heard.text, seconds: heard.seconds, ...(line ? { note: line } : {}) };
      } finally {
        if (dir) await rm(dir, { recursive: true, force: true });
      }
    },
  };
}
