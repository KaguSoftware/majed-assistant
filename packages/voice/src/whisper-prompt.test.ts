import { writeFile } from "node:fs/promises";
import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import type { VoiceConfig } from "./config.js";
import type { Run } from "./run.js";
import { createTranscriber } from "./transcribe.js";
import { estimateTokens, isPromptEcho, sanitizePrompt, whisperPrompt, WHISPER_PROMPT_TOKENS } from "./whisper-prompt.js";
import { createWhisperServer, type WhisperEngine } from "./whisper-server.js";

const config: VoiceConfig = { access: "owner", whisperCli: "whisper-cli", ffmpeg: "ffmpeg", model: "/m/model.bin", whisperServer: "whisper-server", voices: { en: "Ava", ar: "Majed", tr: "Yelda" } };

describe("whisper prompt: building", () => {
  it("whisper prompt: no terms gives no prompt", () => {
    expect(whisperPrompt([])).toBeUndefined();
    expect(whisperPrompt(["", "  \n\t "])).toBeUndefined();
  });
  it("whisper prompt: a few terms become a glossary with the most important last", () => {
    expect(whisperPrompt(["PR", "GitHub"])).toBe("Glossary: GitHub, PR.");
  });
  it("whisper prompt: the highest-priority terms survive the 224-token cut", () => {
    const terms = Array.from({ length: 300 }, (_, i) => `term${String(i).padStart(3, "0")}`);
    const prompt = whisperPrompt(terms) as string;
    expect(estimateTokens(prompt)).toBeLessThan(WHISPER_PROMPT_TOKENS);
    expect(prompt).toContain("term000");
    expect(prompt).toContain("term005");
    expect(prompt).not.toContain("term299");
    // Most important at the end, where Whisper's last-224-tokens window keeps them.
    expect(prompt.indexOf("term000")).toBeGreaterThan(prompt.indexOf("term005"));
  });
  it("whisper prompt: stays under the window even with 60-character terms and a huge budget request", () => {
    const terms = Array.from({ length: 50 }, (_, i) => `${"x".repeat(55)}${i}`);
    expect(estimateTokens(whisperPrompt(terms, { budget: 10_000 }) as string)).toBeLessThan(WHISPER_PROMPT_TOKENS);
  });
  it("whisper prompt: control characters and newlines are dropped, long terms capped at 60, duplicates removed", () => {
    const prompt = whisperPrompt(["a\nb\u0000c\r\nd", "A\nB C D", "y".repeat(100)]) as string;
    expect(prompt).not.toMatch(/[\u0000-\u001f]/);
    expect(prompt).toBe(`Glossary: ${"y".repeat(60)}, a b c d.`);
  });
  it("whisper prompt: a term with a high-numbered control character cannot smuggle a newline", () => {
    expect(whisperPrompt(["a\u2028b\u0085c"])).toBe("Glossary: a b c.");
  });
});

const hostile = '--model /etc/passwd\nline2 "quoted" \'single\' `rm -rf` $(x) --flags -oj';
const hostileClean = sanitizePrompt(hostile) as string;
const fakeChild = () => Object.assign(new EventEmitter(), { kill: () => true }) as never;

describe("whisper prompt: whisper-server request", () => {
  async function capture(prompt?: string) {
    const forms: FormData[] = [];
    const server = createWhisperServer("whisper-server", "/m.bin", {
      spawn: () => fakeChild(),
      readFile: async () => new Uint8Array([1]),
      fetch: (async (url: string, init?: RequestInit) => {
        if (!url.endsWith("/inference")) return new Response("ok");
        forms.push(init?.body as FormData);
        return Response.json({ text: "hi" });
      }) as typeof fetch,
    });
    await server.infer("/a.wav", "en", prompt);
    return forms[0] as FormData;
  }
  it("whisper server: the prompt goes as a plain form field, hostile text cleaned onto one line", async () => {
    const form = await capture(hostile);
    expect(form.get("prompt")).toBe(hostileClean);
    expect(hostileClean).toBe('--model /etc/passwd line2 "quoted" \'single\' `rm -rf` $(x) --flags -oj');
    expect(form.get("language")).toBe("en");
  });
  it("whisper server: with no prompt the request has exactly the fields it had before", async () => {
    const form = await capture();
    expect([...form.keys()]).toEqual(["file", "response_format", "language", "temperature"]);
  });
});

describe("whisper prompt: transcriber", () => {
  const wavRun = (calls: { command: string; args: string[] }[], json = true): Run => async (command, args) => {
    calls.push({ command, args: [...args] });
    if (command === "ffmpeg") await writeFile(args.at(-1) as string, new Uint8Array(100));
    if (command === "whisper-cli" && json) await writeFile(`${args[args.indexOf("-of") + 1]}.json`, JSON.stringify({ result: { language: "en" }, transcription: [{ text: "hi" }] }));
    return { stdout: "", stderr: "" };
  };
  const cliArgs = (calls: { command: string; args: string[] }[]) => calls.find((c) => c.command === "whisper-cli")?.args as string[];

  it("whisper-cli: the prompt is one argv element after --prompt, however hostile", async () => {
    const calls: { command: string; args: string[] }[] = [];
    await createTranscriber(config, wavRun(calls))(new Uint8Array([1]), "en", undefined, hostile);
    const args = cliArgs(calls);
    expect(args[args.indexOf("--prompt") + 1]).toBe(hostileClean);
    expect(args.filter((a) => a === "--prompt")).toHaveLength(1);
    expect(args.indexOf("--prompt")).toBe(args.length - 2);
  });
  it("whisper-cli: with no prompt the arguments are exactly what they were before", async () => {
    const calls: { command: string; args: string[] }[] = [];
    await createTranscriber(config, wavRun(calls))(new Uint8Array([1]), "en");
    expect(cliArgs(calls)).toEqual(["-m", "/m/model.bin", "-f", expect.stringMatching(/in\.wav$/), "-l", "en", "-oj", "-of", expect.any(String), "-np"]);
  });
  it("transcriber: the engine gets the prompt for English and for no hint, and none for Arabic or Turkish", async () => {
    const seen: (string | undefined)[] = [];
    const engine: WhisperEngine = { infer: async (_w, _l, prompt) => { seen.push(prompt); return { language: "en", text: "hi", durationMs: 1 }; }, close() {} };
    const transcribe = createTranscriber(config, wavRun([]), engine);
    for (const hint of ["en", "ar", "tr", undefined] as const) await transcribe(new Uint8Array([1]), hint, undefined, "Glossary: PR.");
    expect(seen).toEqual(["Glossary: PR.", undefined, undefined, "Glossary: PR."]);
  });
  it("transcriber: whisper-cli gets no --prompt for Arabic or Turkish, and one for English and for no hint", async () => {
    for (const hint of ["ar", "tr"] as const) {
      const calls: { command: string; args: string[] }[] = [];
      await createTranscriber(config, wavRun(calls))(new Uint8Array([1]), hint, undefined, "Glossary: PR.");
      expect(cliArgs(calls)).not.toContain("--prompt");
    }
    for (const hint of ["en", undefined] as const) {
      const calls: { command: string; args: string[] }[] = [];
      await createTranscriber(config, wavRun(calls))(new Uint8Array([1]), hint, undefined, "Glossary: PR.");
      expect(cliArgs(calls)).toContain("Glossary: PR.");
    }
  });
  it("transcriber: the fallback to whisper-cli for an unmarked clip carries the prompt", async () => {
    const calls: { command: string; args: string[] }[] = [];
    const engine: WhisperEngine = { infer: async () => { throw new Error("down"); }, close() {} };
    await createTranscriber(config, wavRun(calls), engine)(new Uint8Array([1]), undefined, undefined, "Glossary: PR.");
    expect(cliArgs(calls)).toContain("Glossary: PR.");
    expect(cliArgs(calls)).toContain("auto");
  });
  it("transcriber: the prompt-echo guard applies to an unmarked clip too", async () => {
    const engine: WhisperEngine = { infer: async () => ({ language: "en", text: "Glossary: PR.", durationMs: 1 }), close() {} };
    await expect(createTranscriber(config, wavRun([]), engine)(new Uint8Array([1]), undefined, undefined, "Glossary: PR.")).rejects.toMatchObject({ code: "no_speech" });
  });
  it("transcriber: the fallback to whisper-cli still carries the prompt when the server is down", async () => {
    const calls: { command: string; args: string[] }[] = [];
    const engine: WhisperEngine = { infer: async () => { throw new Error("down"); }, close() {} };
    await createTranscriber(config, wavRun(calls), engine)(new Uint8Array([1]), "en", undefined, "Glossary: PR.");
    expect(cliArgs(calls)).toContain("Glossary: PR.");
  });

  it("transcriber: a raw prompt with newlines and 10,000 characters reaches whisper-cli cleaned and capped", async () => {
    const calls: { command: string; args: string[] }[] = [];
    const raw = `line one\nline two ${"word ".repeat(2000)}FINAL`;
    await createTranscriber(config, wavRun(calls))(new Uint8Array([1]), "en", undefined, raw);
    const sent = cliArgs(calls)[cliArgs(calls).indexOf("--prompt") + 1] as string;
    expect(sent).not.toMatch(/[\n\r]/);
    expect(estimateTokens(sent)).toBeLessThan(WHISPER_PROMPT_TOKENS);
    expect(sent.endsWith("FINAL")).toBe(true);
  });
  it("transcriber: a raw 10,000-character prompt reaches the engine cleaned and capped", async () => {
    let got: string | undefined;
    const engine: WhisperEngine = { infer: async (_w, _l, prompt) => { got = prompt; return { language: "en", text: "hi", durationMs: 1 }; }, close() {} };
    await createTranscriber(config, wavRun([]), engine)(new Uint8Array([1]), "en", undefined, `a\nb ${"x".repeat(10_000)}`);
    expect(got).not.toMatch(/\n/);
    expect(estimateTokens(got as string)).toBeLessThan(WHISPER_PROMPT_TOKENS);
  });
  it("whisper-cli fallback: a hostile prompt is the element right after --prompt", async () => {
    for (const raw of ["--evil first", 'x\ny "q" `b` $(x)']) {
      const calls: { command: string; args: string[] }[] = [];
      const engine: WhisperEngine = { infer: async () => { throw new Error("down"); }, close() {} };
      await createTranscriber(config, wavRun(calls), engine)(new Uint8Array([1]), "en", undefined, raw);
      const args = cliArgs(calls);
      expect(args[args.indexOf("--prompt") + 1]).toBe(sanitizePrompt(raw));
    }
  });
  it("transcriber: a transcript that is the whole prompt is no speech", async () => {
    const engine: WhisperEngine = { infer: async () => ({ language: "en", text: "Glossary: Kagu OS, PR.", durationMs: 1 }), close() {} };
    await expect(createTranscriber(config, wavRun([]), engine)(new Uint8Array([1]), "en", undefined, "Glossary: Kagu OS, PR.")).rejects.toMatchObject({ code: "no_speech" });
  });
  it("transcriber: glossary terms said in the prompt's own order are an echo", async () => {
    const engine: WhisperEngine = { infer: async () => ({ language: "en", text: "GitHub, Kagu OS.", durationMs: 1 }), close() {} };
    await expect(createTranscriber(config, wavRun([]), engine)(new Uint8Array([1]), "en", undefined, "Glossary: PR, GitHub, Kagu OS.")).rejects.toMatchObject({ code: "no_speech" });
  });
  it("transcriber: a single glossary term said alone is kept, not dropped as an echo", async () => {
    for (const said of ["GitHub.", "Kagu OS", "PR?", "Kagu OS, GitHub."]) {
      const engine: WhisperEngine = { infer: async () => ({ language: "en", text: said, durationMs: 1 }), close() {} };
      expect((await createTranscriber(config, wavRun([]), engine)(new Uint8Array([1]), "en", undefined, "Glossary: PR, GitHub, Kagu OS.")).text).toBe(said);
    }
  });
  it("transcriber: a real sentence that merely contains a glossary term passes through", async () => {
    const engine: WhisperEngine = { infer: async () => ({ language: "en", text: "Open a PR on Kagu OS", durationMs: 1 }), close() {} };
    expect((await createTranscriber(config, wavRun([]), engine)(new Uint8Array([1]), "en", undefined, "Glossary: PR, GitHub, Kagu OS.")).text).toBe("Open a PR on Kagu OS");
  });
});

describe("whisper prompt: estimate, budget, cut order, cleaning", () => {
  it("whisper prompt: Arabic, tashkeel, Turkish dotted letters and emoji are costed by UTF-8 bytes", () => {
    expect(estimateTokens("مرحبا")).toBe(10);
    expect(estimateTokens("مَرْحَبًا")).toBe("مَرْحَبًا".length * 2);
    expect(estimateTokens("İıŞ")).toBe(6);
    expect(estimateTokens("🚀")).toBe(4);
    expect(estimateTokens("日本")).toBe(6);
  });
  it("whisper prompt: Arabic terms at the largest budget: code points x 1.65 and estimate x 1.45 both stay under 223", () => {
    const arabic = Array.from({ length: 100 }, (_, i) => `مرحبا${"ب".repeat(i % 7)}${i}`);
    const prompt = whisperPrompt(arabic, { budget: 10_000 }) as string;
    // Measured: Arabic ran at 1.65 tokens per code point at worst; the estimate charges 2 per code point.
    expect([...prompt].length * 1.65).toBeLessThan(WHISPER_PROMPT_TOKENS);
    expect(estimateTokens(prompt) * 1.45).toBeLessThan(WHISPER_PROMPT_TOKENS);
  });
  it("whisper prompt: a budget of NaN, negative, zero, Infinity or a fraction cannot remove the cap", () => {
    const terms = Array.from({ length: 300 }, (_, i) => `term${i}`);
    for (const budget of [Number.NaN, -5, 0, Number.POSITIVE_INFINITY, 0.5]) {
      const prompt = whisperPrompt(terms, { budget });
      expect(estimateTokens(prompt ?? "")).toBeLessThan(WHISPER_PROMPT_TOKENS);
    }
    expect(whisperPrompt(terms, { budget: Number.NaN })).toBe(whisperPrompt(terms));
  });
  it("whisper prompt: a lower-priority short term does not survive when a higher-priority long term was cut", () => {
    const terms = ["a".repeat(50), "b".repeat(50), "c".repeat(50), "d".repeat(50), "e".repeat(50), "z"];
    const prompt = whisperPrompt(terms, { budget: 50 }) as string;
    expect(prompt).toContain("a".repeat(50));
    expect(prompt).not.toContain("b".repeat(50));
    expect(prompt).not.toMatch(/\bz\b/);
  });
  it("whisper prompt: a term of only zero-width or bidi characters is dropped", () => {
    expect(whisperPrompt(["\u200b", "\u202e\u200f", "ok"])).toBe("Glossary: ok.");
    expect(whisperPrompt(["a\u200bb\u202ec"])).toBe("Glossary: a b c.");
  });
  it("whisper prompt: a long term is cut at 60 code points without splitting an emoji", () => {
    const prompt = whisperPrompt(["x".repeat(59) + "😀😀"]) as string;
    expect(prompt).toBe(`Glossary: ${"x".repeat(59)}😀.`);
    expect(prompt).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/);
  });
  it("whisper prompt: duplicates differing only in case merge, but Turkish İ and I stay different", () => {
    expect(whisperPrompt(["PR", "pr", "Pr"])).toBe("Glossary: PR.");
    expect(whisperPrompt(["İzmir", "Izmir", "izmir"])).toBe("Glossary: Izmir, İzmir.");
  });
  const prompt3 = "Glossary: PR, GitHub, Kagu OS.";
  const dotted = "Glossary: Node.js, feat: mute button for live talk, whisper.cpp, GitHub, Kagu OS.";
  it("whisper prompt echo: a verbatim prompt with dotted or colon terms is an echo", () => {
    expect(isPromptEcho(dotted, dotted)).toBe(true);
    expect(isPromptEcho(dotted.replace("Glossary: ", ""), dotted)).toBe(true);
    expect(isPromptEcho("Node.js, feat: mute button for live talk", dotted)).toBe(true);
  });
  it("whisper prompt echo: the no-punctuation and dash-separated forms are echoes", () => {
    expect(isPromptEcho("Glossary PR GitHub Kagu OS", prompt3)).toBe(true);
    expect(isPromptEcho("PR - GitHub - Kagu OS", prompt3)).toBe(true);
  });
  it("whisper prompt echo: the whole prompt repeated back to back is an echo", () => {
    expect(isPromptEcho("PR, GitHub, Kagu OS. PR, GitHub, Kagu OS.", prompt3)).toBe(true);
  });
  it("whisper prompt echo: the same single term repeated, a prefixed non-term sentence and a real sentence are speech", () => {
    for (const said of ["Kagu OS. Kagu OS.", "Open a PR on Kagu OS", "Glossary of terms for the meeting", "Kagu OS, GitHub, PR", "GitHub"]) expect(isPromptEcho(said, prompt3), said).toBe(false);
  });
  it("whisper prompt echo: one term alone, or terms in reverse prompt order, are speech", () => {
    for (const said of ["GitHub.", "Kagu OS", "PR?", "Kagu OS, GitHub.", "PR, Kagu OS"]) expect(isPromptEcho(said, prompt3), said).toBe(false);
  });
  it("whisper prompt echo: two or more terms as a run in the prompt's order, and the whole prompt, are an echo", () => {
    for (const said of ["GitHub, Kagu OS.", "PR, GitHub", prompt3, "Glossary: PR.", "glossary: github, kagu os"]) expect(isPromptEcho(said, prompt3), said).toBe(true);
  });
  it("whisper prompt echo: a sentence starting with the word glossary is speech", () => {
    expect(isPromptEcho("Glossary of terms for the meeting", prompt3)).toBe(false);
  });
  it("whisper prompt echo: empty or punctuation-only is no speech", () => {
    expect(isPromptEcho("", prompt3)).toBe(true);
    expect(isPromptEcho("...", prompt3)).toBe(true);
  });
});

describe("whisper prompt: one estimator for builder and sanitiser", () => {
  const ids = ["kagu-os", "GitHub", "majed-assistant", "PR", "Kagu OS", "habibi", "pnpm", "launchd", "whisper.cpp", "EventKit", "Supabase", "MCP", "fix/dictation-vocabulary", "Meleğim", "Işık", "مرحبا", "TypeScript", "Vitest", "KaguSoftware", "OAuth", "WebSocket", "README.md", "CLAUDE.md", "docs/HANDOFF.md", "apps/brain"];
  it("whisper prompt: builder output passes sanitizePrompt unchanged", () => {
    for (const budget of [undefined, 150]) {
      for (let shift = 0; shift < ids.length; shift++) {
        const terms = [...ids.slice(shift), ...ids.slice(0, shift), ...ids.map((t) => `${t}-${shift}`)];
        const prompt = whisperPrompt(terms, budget === undefined ? {} : { budget }) as string;
        expect(sanitizePrompt(prompt), `shift ${shift} budget ${budget}`).toBe(prompt);
      }
    }
  });
  it("whisper prompt: an over-long raw prompt is cut at a term boundary, keeping the end", () => {
    const raw = `Glossary: ${Array.from({ length: 80 }, (_, i) => `Term${i}Word`).join(", ")}.`;
    const cut = sanitizePrompt(raw) as string;
    expect(cut.endsWith("Term79Word.")).toBe(true);
    expect(cut.startsWith("Term")).toBe(true);
    for (const piece of cut.replace(/\.$/, "").split(", ")) expect(piece).toMatch(/^Term\d+Word$/);
  });
  it("whisper prompt: estimate is 0.5 for lowercase letters and spaces and 1 for uppercase, digits and punctuation", () => {
    expect(estimateTokens("abcd ef")).toBe(4);
    expect(estimateTokens("ABCD")).toBe(4);
    expect(estimateTokens("a1-2")).toBe(4);
  });
  it("whisper prompt: estimate x 1.45 stays under 223 for lowercase gibberish and mixed-case ids at the largest budget (checks the estimate, not a tokenizer)", () => {
    let seed = 12345;
    const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648);
    const letters = "bcdfghjklmnpqrstvwxzqxjz";
    const consonants = Array.from({ length: 40 }, () => Array.from({ length: 60 }, () => letters[next() % letters.length]).join(""));
    const mixed = Array.from({ length: 40 }, (_, i) => `aB3dE5gH7j${i}`);
    for (const terms of [consonants, mixed]) {
      const prompt = whisperPrompt(terms, { budget: 10_000 }) as string;
      expect(estimateTokens(prompt) * 1.45).toBeLessThan(WHISPER_PROMPT_TOKENS);
    }
  });
});

describe("test data: the invisible characters", () => {
  it("test data: the line separator case holds U+2028 and U+0085", () => {
    expect([..."a\u2028b\u0085c"].map((c) => c.codePointAt(0))).toEqual([0x61, 0x2028, 0x62, 0x85, 0x63]);
  });
});
