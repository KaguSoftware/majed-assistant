import { readFile } from "node:fs/promises";
import { z } from "zod";

// Own copy of the vocabulary contract for this package. packages/voice/src/vocabulary.ts will replace it.
export const VocabularyTermSchema = z.object({
  term: z.string().min(1),
  spoken: z.array(z.string()),
  heardAs: z.array(z.string()),
  source: z.enum(["repo", "branch", "pr", "person", "terms", "manual"]),
  priority: z.number().min(0).max(100),
});
export type VocabularyTerm = z.infer<typeof VocabularyTermSchema>;

export const VocabularySchema = z.object({
  version: z.literal(1),
  generatedAt: z.string(),
  terms: z.array(VocabularyTermSchema),
});
export type Vocabulary = z.infer<typeof VocabularySchema>;

/** Reads the file and returns the terms sorted by priority, highest first. */
export async function loadVocabulary(path: string): Promise<VocabularyTerm[]> {
  const parsed = VocabularySchema.parse(JSON.parse(await readFile(path, "utf8")));
  return [...parsed.terms].sort((a, b) => b.priority - a.priority);
}

/** The terms as one prompt line, highest priority first, stopping before `maxChars`. */
export function vocabularyPrompt(terms: readonly VocabularyTerm[], maxChars = 400): string {
  const picked: string[] = [];
  let length = "Vocabulary: .".length;
  for (const t of terms) {
    if (picked.includes(t.term)) continue;
    if (length + t.term.length + 2 > maxChars) break;
    picked.push(t.term);
    length += t.term.length + 2;
  }
  return picked.length ? `Vocabulary: ${picked.join(", ")}.` : "";
}
