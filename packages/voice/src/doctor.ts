import type { DoctorCheck, DoctorResult } from "@assistant/mcp-server";
import { access } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { VoiceConfig } from "./config.js";
import { LanguageSchema } from "./language.js";
import { baseVoiceName, parseSayVoices, resolveVoice } from "./voices.js";
import type { Run } from "./run.js";

const ok = (detail: string): DoctorResult => ({ status: "ok", detail });
const warn = (detail: string, fix: string): DoctorResult => ({ status: "skip", detail: `WARNING: ${detail}`, fix });
const MANAGE_VOICES = "System Settings > Accessibility > Spoken Content > System voice > Manage Voices";
const fail = (detail: string, fix: string): DoctorResult => ({ status: "fail", detail, fix });

const RECOGNISER_LANGUAGES = ["en-US", "ar-SA", "tr-TR"] as const;
const RecogniserLineSchema = z.string().regex(/^((en-US|ar-SA|tr-TR) (ok|missing)|mode (all|english)|min_confidence [0-9.]+)$/);

export interface Recognisers {
  states: Record<(typeof RECOGNISER_LANGUAGES)[number], "ok" | "missing">;
  /** VOICE_APPLE_MODE as the helper reads it. A helper that does not print it is from before the setting, which means `all`. */
  mode: "all" | "english";
  /** The minimum confidence English-only mode is using, when the helper says. */
  minConfidence?: number;
}

/** The helper's `--recognisers` output: exactly one valid line for each of the three languages and at most one mode line, or undefined. */
export function parseRecognisers(stdout: string): Recognisers | undefined {
  const lines = stdout.split("\n").map((line) => line.trim()).filter((line) => line !== "");
  const found = new Map<string, string>();
  let mode: string | undefined;
  let minConfidence: number | undefined;
  for (const line of lines) {
    if (!RecogniserLineSchema.safeParse(line).success) return undefined;
    const [key, state] = line.split(" ") as [string, string];
    if (key === "min_confidence") {
      const value = z.number().min(0.5).max(1).safeParse(Number(state));
      if (minConfidence !== undefined || !value.success) return undefined;
      minConfidence = value.data;
    } else if (key === "mode") {
      if (mode !== undefined) return undefined;
      mode = state;
    } else {
      if (found.has(key)) return undefined;
      found.set(key, state);
    }
  }
  if (found.size !== RECOGNISER_LANGUAGES.length) return undefined;
  return {
    states: Object.fromEntries(RECOGNISER_LANGUAGES.map((language) => [language, found.get(language)])) as Recognisers["states"],
    mode: mode === "english" ? "english" : "all",
    ...(minConfidence === undefined ? {} : { minConfidence }),
  };
}

/** Where helper/build.sh puts the push-to-talk menu bar helper. */
export const HELPER_BINARY = fileURLToPath(new URL("../helper/.build/PushToTalk.app/Contents/MacOS/push-to-talk", import.meta.url));

export function createDoctorChecks(config: VoiceConfig, run: Run, helperBinary: string = HELPER_BINARY): DoctorCheck[] {
  return [
    {
      name: "push-to-talk helper",
      async run() {
        try {
          await run(helperBinary, ["--self-test"], { timeoutMs: 10_000 });
          return ok("built; open it to use the Mac hotkey");
        } catch (error) {
          return (error as NodeJS.ErrnoException).code === "ENOENT"
            ? fail("the Mac hotkey helper is not built", "run: packages/voice/helper/build.sh")
            : fail("the Mac hotkey helper failed its self-test", "run: packages/voice/helper/build.sh");
        }
      },
    },
    {
      name: "whisper",
      async run() {
        try {
          await run(config.whisperCli, ["--help"], { timeoutMs: 10_000 });
        } catch (error) {
          // whisper-cli exits non-zero on --help in some builds; a missing binary is the only real failure.
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return fail("whisper-cli not found", "run: brew install whisper-cpp");
        }
        try {
          await access(config.model);
        } catch {
          return fail("model file missing", `download ggml-large-v3-turbo.bin from huggingface.co/ggerganov/whisper.cpp to ${config.model}`);
        }
        return ok("whisper-cli and the large-v3-turbo model are installed");
      },
    },
    {
      name: "ffmpeg",
      async run() {
        try {
          await run(config.ffmpeg, ["-version"], { timeoutMs: 10_000 });
          return ok("ffmpeg found");
        } catch {
          return fail("ffmpeg not found", "run: brew install ffmpeg");
        }
      },
    },
    {
      name: "macos voices",
      async run() {
        let stdout: string;
        try {
          stdout = (await run("say", ["-v", "?"], { timeoutMs: 10_000 })).stdout;
        } catch {
          return fail("the say command failed", "this runs on macOS only");
        }
        const installed = parseSayVoices(stdout);
        const found = LanguageSchema.options.map((language) => ({ language, wanted: config.voices[language], voice: resolveVoice(installed, config.voices[language]) }));
        const missing = found.filter((entry) => !entry.voice);
        if (missing.length > 0) {
          return fail(`not downloaded: ${missing.map((m) => baseVoiceName(m.wanted)).join(", ")}`, MANAGE_VOICES);
        }
        const notPremium = found.filter((entry) => entry.voice?.quality !== "premium");
        if (notPremium.length > 0) {
          const list = notPremium.map((m) => `${baseVoiceName(m.wanted)} (${m.voice?.quality})`).join(", ");
          return warn(`Premium voice not downloaded for ${list}; the best installed version is used`, `${MANAGE_VOICES}, or choose another voice with VOICE_EN, VOICE_AR or VOICE_TR`);
        }
        return ok(found.map((entry) => entry.voice?.name).join(", ") + " installed");
      },
    },
    {
      name: "on-device recognition",
      async run() {
        const rebuild = "run: packages/voice/helper/build.sh, then quit Push to Talk from the menu bar and open it again";
        let stdout: string;
        try {
          stdout = (await run(helperBinary, ["--recognisers"], { timeoutMs: 10_000 })).stdout;
        } catch {
          return warn("on-device recognition was not checked: the Mac helper is not built, or is too old to answer --recognisers", rebuild);
        }
        const parsed = parseRecognisers(stdout);
        if (!parsed) return warn("on-device recognition was not checked: the Mac helper gave an unexpected answer, so it needs rebuilding", rebuild);
        const { states, mode, minConfidence } = parsed;
        // The hotkey has one key per language, and a language without an on-device model turns off only its own key.
        // VOICE_APPLE_MODE and the all-three rule now belong to the wake phrase alone.
        const keyNames = { "en-US": "English", "ar-SA": "Arabic", "tr-TR": "Turkish" } as const;
        const keysOn = RECOGNISER_LANGUAGES.filter((language) => states[language] === "ok").map((language) => keyNames[language]);
        const keysOff = RECOGNISER_LANGUAGES.filter((language) => states[language] === "missing").map((language) => keyNames[language]);
        const keys = `Hotkey keys on: ${keysOn.join(", ") || "none"}${keysOff.length > 0 ? `; off: ${keysOff.join(", ")}` : ""}.`;
        const addLanguages = "System Settings > Keyboard > Dictation > Languages: add the missing languages and let them download";
        if (mode === "english") {
          if (states["en-US"] === "missing") {
            return fail(`English-only mode is on, but English has no on-device recognition, so the English key and the wake phrase recognise nothing. ${keys}`, addLanguages);
          }
          return warn(
            `English-only mode is on for the wake phrase (minimum confidence ${minConfidence ?? "default"}): Arabic and Turkish after it rely on the confidence check, so a low-confidence result is not used and you are asked to say it again. ${keys}`,
            `${addLanguages} (turns on those keys); set VOICE_APPLE_MODE=all for the wake phrase once all three are there, or raise VOICE_APPLE_MIN_CONFIDENCE if they are misread as English`,
          );
        }
        const missing = RECOGNISER_LANGUAGES.filter((language) => states[language] === "missing");
        if (missing.length === 0) return ok("English, Arabic and Turkish are recognised on this Mac: all three hotkey keys and the wake phrase work");
        return fail(
          `no on-device recognition for ${missing.join(", ")}. ${keys} The wake phrase recognises nothing until all three are there (or VOICE_APPLE_MODE=english is set)`,
          addLanguages,
        );
      },
    },
    {
      name: "whisper server",
      async run() {
        try {
          await run(config.whisperServer, ["--help"], { timeoutMs: 10_000 });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") {
            return warn("whisper-server not found; the backup recogniser starts a new process for every question", "run: brew install whisper-cpp");
          }
        }
        return ok("whisper-server found; the model stays loaded after the first backup question");
      },
    },
  ];
}
