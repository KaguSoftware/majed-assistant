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
const RecogniserLineSchema = z.string().regex(/^((en-US|ar-SA|tr-TR) (ok|missing)|mode (all|english)|min_confidence [0-9.]+|new (en-US|ar-SA|tr-TR) (ok|missing|unsupported))$/);
type Language = (typeof RECOGNISER_LANGUAGES)[number];
type NewEngineState = "ok" | "missing" | "unsupported";

export interface Recognisers {
  /** The older on-device recogniser (SFSpeechRecognizer) per language: the wake phrase uses only this. */
  states: Record<Language, "ok" | "missing">;
  /**
   * The newer engine (DictationTranscriber) per language, from `new <locale> <state>` lines. Absent when the helper
   * is older than these lines (15 Dec): then a key with no older recogniser is "not known", never guessed off.
   */
  newEngine?: Record<Language, NewEngineState>;
  /** VOICE_APPLE_MODE as the helper reads it. A helper that does not print it is from before the setting, which means `all`. */
  mode: "all" | "english";
  /** The minimum confidence English-only mode is using, when the helper says. */
  minConfidence?: number;
}

/** The helper's `--recognisers` output: exactly one valid line for each of the three languages and at most one mode line, or undefined. */
export function parseRecognisers(stdout: string): Recognisers | undefined {
  const lines = stdout.split("\n").map((line) => line.trim()).filter((line) => line !== "");
  const found = new Map<string, string>();
  const fresh = new Map<string, NewEngineState>();
  let mode: string | undefined;
  let minConfidence: number | undefined;
  for (const line of lines) {
    if (!RecogniserLineSchema.safeParse(line).success) return undefined;
    const [key, state, third] = line.split(" ") as [string, string, string | undefined];
    if (key === "new") {
      if (fresh.has(state)) return undefined;
      fresh.set(state, third as NewEngineState);
    } else if (key === "min_confidence") {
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
  // The new-engine lines are all three or none.
  if (fresh.size !== 0 && fresh.size !== RECOGNISER_LANGUAGES.length) return undefined;
  return {
    states: Object.fromEntries(RECOGNISER_LANGUAGES.map((language) => [language, found.get(language)])) as Recognisers["states"],
    ...(fresh.size === 0 ? {} : { newEngine: Object.fromEntries(RECOGNISER_LANGUAGES.map((language) => [language, fresh.get(language)])) as Record<Language, NewEngineState> }),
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
        const { states, newEngine, mode, minConfidence } = parsed;
        // The hotkey has one key per language. A key works when its newer engine's model is on this Mac (pressing the
        // key downloads it) or its older recogniser is. VOICE_APPLE_MODE and the all-three rule belong to the wake
        // phrase alone, which uses only the older recogniser.
        const keyNames = { "en-US": "English", "ar-SA": "Arabic", "tr-TR": "Turkish" } as const;
        const keyState = (language: Language): "on" | "off" | "unknown" => {
          if (states[language] === "ok" || newEngine?.[language] === "ok") return "on";
          return newEngine ? "off" : "unknown";
        };
        const named = (wanted: "on" | "off" | "unknown") => RECOGNISER_LANGUAGES.filter((language) => keyState(language) === wanted).map((language) => keyNames[language]);
        // A key the older recogniser alone serves works only while Push to Talk has the Speech Recognition permission;
        // the newer engine does not need it. An older helper does not say which engine serves a key, so no note then.
        const onlyOlder = (language: Language) => states[language] === "ok" && newEngine !== undefined && newEngine[language] !== "ok";
        const keysOn = RECOGNISER_LANGUAGES.filter((language) => keyState(language) === "on").map((language) =>
          onlyOlder(language) ? `${keyNames[language]} (needs the Speech Recognition permission)` : keyNames[language],
        );
        const [keysOff, keysUnknown] = [named("off"), named("unknown")];
        const keys =
          `Hotkey keys on: ${keysOn.join(", ") || "none"}` +
          (keysOff.length > 0 ? `; off: ${keysOff.join(", ")}` : "") +
          (keysUnknown.length > 0 ? `; not known, rebuild the helper: ${keysUnknown.join(", ")}` : "") +
          ".";
        const keyFixes = [...keysOff, ...keysUnknown].map((name) =>
          name === "English"
            ? "English key: add English in System Settings > Keyboard > Dictation"
            : `${name} key: press the ${name} key once (its model downloads) or add ${name} in System Settings > Keyboard > Dictation`,
        );
        const wakeFix = "wake phrase: System Settings > Keyboard > Dictation > Languages: add the missing languages and let them download (it uses the older recogniser, which pressing a key does not install)";
        const fixes = (wake: boolean) => [...keyFixes, ...(wake ? [wakeFix] : [])].join("; ");
        if (mode === "english") {
          if (states["en-US"] === "missing") {
            return fail(`English-only mode is on, but the older English recogniser is missing, so the wake phrase recognises nothing. ${keys}`, fixes(true));
          }
          return warn(
            `English-only mode is on for the wake phrase (minimum confidence ${minConfidence ?? "default"}): Arabic and Turkish after it rely on the confidence check, so a low-confidence result is not used and you are asked to say it again. ${keys}`,
            [...keyFixes, "set VOICE_APPLE_MODE=all for the wake phrase once all three languages are in System Settings > Keyboard > Dictation > Languages, or raise VOICE_APPLE_MIN_CONFIDENCE if they are misread as English"].join("; "),
          );
        }
        const missing = RECOGNISER_LANGUAGES.filter((language) => states[language] === "missing");
        if (missing.length === 0) return ok(`English, Arabic and Turkish are recognised on this Mac: all three hotkey keys and the wake phrase work. ${keys}`);
        return fail(
          `the wake phrase's older recogniser is missing ${missing.join(", ")}, so the wake phrase recognises nothing until all three are there (or VOICE_APPLE_MODE=english is set). ${keys}`,
          fixes(true),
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
