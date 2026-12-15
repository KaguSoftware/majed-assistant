import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { SCRIPT_FILE } from "./paths.ts";

export const LangSchema = z.enum(["en", "ar", "tr"]);
export type Lang = z.infer<typeof LangSchema>;
export const CategorySchema = z.enum(["short", "jargon", "arabic", "turkish", "noise", "confusable"]);
export type Category = z.infer<typeof CategorySchema>;

export const SentenceSchema = z.object({
  id: z.string().regex(/^[a-z]\d{2}$/),
  lang: LangSchema,
  category: CategorySchema,
  /** The reference text, as it should come out. */
  text: z.string().min(1),
  /** Vocabulary terms that must come out exactly as written here. */
  terms: z.array(z.string().min(1)),
  /** Terms (a subset of `terms`) deliberately NOT in the vocabulary list: they show what the list does not help with. */
  outOfList: z.array(z.string().min(1)).optional(),
  /** Other spellings that count as right (compound and hyphen variants): WER is taken against the best match. */
  accept: z.array(z.string().min(1)).optional(),
  /** Confusable sentences: the vocabulary terms their ordinary words sound like. Each must be a term some engine is given. */
  targets: z.array(z.string().min(1)).optional(),
  /** A pronunciation hint shown by the recorder ("Vite is said veet"). Not scored. */
  pronounce: z.string().optional(),
  /** How to say symbols and paths aloud, shown by the recorder ("lane slash voice"). */
  spoken: z.string().optional(),
  /** Noise clips repeat an earlier sentence, read with the TV on. */
  repeatOf: z.string().optional(),
});
export type Sentence = z.infer<typeof SentenceSchema>;

export const ScriptSchema = z
  .object({ version: z.literal(1), sentences: z.array(SentenceSchema).min(1) })
  .superRefine((script, ctx) => {
    const byId = new Map<string, Sentence>();
    for (const s of script.sentences) {
      if (byId.has(s.id)) ctx.addIssue({ code: "custom", message: `duplicate id ${s.id}` });
      byId.set(s.id, s);
    }
    const position = new Map(script.sentences.map((s, i) => [s.id, i]));
    for (const s of script.sentences) {
      if (s.category === "noise") {
        const original = s.repeatOf ? byId.get(s.repeatOf) : undefined;
        if (!original || (position.get(original.id) ?? Infinity) >= (position.get(s.id) ?? 0)) ctx.addIssue({ code: "custom", message: `${s.id}: noise needs repeatOf pointing at an earlier sentence` });
        else if (original.text !== s.text) ctx.addIssue({ code: "custom", message: `${s.id}: noise text differs from ${original.id}` });
        else if (original.lang !== s.lang) ctx.addIssue({ code: "custom", message: `${s.id}: noise lang differs from ${original.id}` });
        else if (JSON.stringify(original.terms) !== JSON.stringify(s.terms)) ctx.addIssue({ code: "custom", message: `${s.id}: noise terms differ from ${original.id}` });
      } else if (s.repeatOf) ctx.addIssue({ code: "custom", message: `${s.id}: only noise sentences may repeat another` });
    }
  });
export type Script = z.infer<typeof ScriptSchema>;

export function parseScript(json: unknown): Script {
  return ScriptSchema.parse(json);
}

export async function loadScript(path: string = SCRIPT_FILE): Promise<Script> {
  return parseScript(JSON.parse(await readFile(path, "utf8")));
}

export const NOISE_INSTRUCTION = "Say this one with the TV (or other background noise) on.";

/** The reference text and every accepted variant. */
export const references = (s: Sentence): string[] => [s.text, ...(s.accept ?? [])];

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
/** Hash of the sentence text a take was read from. A changed text needs a new take; an added accepted spelling does not. */
export const sentenceHash = (s: Sentence): string => sha256(s.text);
/** Hash of the accepted spellings, recorded for information only. */
export const acceptHash = (s: Sentence): string => sha256(JSON.stringify(s.accept ?? []));
/** Hash of the whole script as it is now. */
export const scriptHash = (script: Script): string => sha256(JSON.stringify(script));
