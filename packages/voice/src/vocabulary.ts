/**
 * The vocabulary file every speech engine reads: `<dataDir>/vocabulary.json`, written by the brain
 * (apps/brain/src/vocabulary.ts) and read here. It holds Majed's jargon (repo names, branches, people, terms)
 * so a recogniser can be told what to listen for. It stays on this Mac: nothing in it goes to Supabase or cloud logs.
 */
import { readFile } from "node:fs/promises";
import { z } from "zod";

export const VOCABULARY_VERSION = 1;

export const VocabularySourceSchema = z.enum(["repo", "branch", "pr", "person", "terms", "manual"]);
export type VocabularySource = z.infer<typeof VocabularySourceSchema>;

export const VocabularyTermSchema = z.object({
  /** The exact written form to output: "TouchPadel". */
  term: z.string().min(1),
  /** How it is said aloud, lowercase words: ["touch padel"]. */
  spoken: z.array(z.string().min(1).refine((v) => v === v.toLowerCase(), "spoken forms are lowercase")).min(1),
  /** Known mishearings: ["touch paddle"]. */
  heardAs: z.array(z.string()),
  source: VocabularySourceSchema,
  /** 0 to 100; higher is more important. */
  priority: z.number().int().min(0).max(100),
});
export type VocabularyTerm = z.infer<typeof VocabularyTermSchema>;

export const VocabularySchema = z.object({
  version: z.literal(VOCABULARY_VERSION),
  generatedAt: z.iso.datetime({ offset: true }),
  /** Sorted by priority descending, ties in the writer's order (the generator writes the most recently used first), so the top N are the first N. */
  terms: z.array(VocabularyTermSchema),
});
export type Vocabulary = z.infer<typeof VocabularySchema>;

/** Thrown by `readVocabulary` when the file exists but is not valid. A missing file is not an error. */
export class VocabularyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VocabularyError";
  }
}

export const emptyVocabulary = (): Vocabulary => ({ version: VOCABULARY_VERSION, generatedAt: new Date(0).toISOString(), terms: [] });

/** A missing file is an empty vocabulary. Invalid JSON or a wrong shape throws a `VocabularyError`. */
export async function readVocabulary(file: string): Promise<Vocabulary> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyVocabulary();
    throw new VocabularyError(`${file} could not be read`);
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new VocabularyError(`${file} is not valid JSON`);
  }
  const parsed = VocabularySchema.safeParse(json);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new VocabularyError(`${file}: ${issue?.path.join(".") || "file"} ${issue?.message ?? "is invalid"}`);
  }
  return parsed.data;
}

/** The `n` most important terms: a stable sort by priority only, so equal priorities keep the file's order and a hand-edited file still gives the right ones. */
export function topTerms(vocabulary: Vocabulary, n: number): VocabularyTerm[] {
  const byPriority = [...vocabulary.terms].sort((a, b) => b.priority - a.priority);
  return byPriority.slice(0, Math.max(0, Math.trunc(n)));
}
