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

/** Priority by source type, the same rule the live generator uses. It never looks at what the script says. */
export const SOURCE_PRIORITY: Record<VocabularyTerm["source"], number> = { terms: 100, repo: 80, person: 70, branch: 60, pr: 40, manual: 50 };

/** Highest priority first; ties in alphabetical order (case-insensitive). */
export function sortVocabulary(terms: readonly VocabularyTerm[]): VocabularyTerm[] {
  return [...terms].sort((a, b) => b.priority - a.priority || a.term.toLowerCase().localeCompare(b.term.toLowerCase(), "en") || (a.term < b.term ? -1 : a.term > b.term ? 1 : 0));
}

/** Reads the file and returns the terms sorted: priority descending, ties alphabetical. */
export async function loadVocabulary(path: string): Promise<VocabularyTerm[]> {
  return sortVocabulary(VocabularySchema.parse(JSON.parse(await readFile(path, "utf8"))).terms);
}

/** Every "+" variant is handed this many terms, the same list; each engine then applies its own limit. */
export const SHARED_VOCABULARY_SIZE = 100;
export const sharedVocabulary = (sorted: readonly VocabularyTerm[]) => sorted.slice(0, SHARED_VOCABULARY_SIZE);

/** Rough token count: about 3 characters per token for these names. An estimate, not a tokenizer. */
export const estimateTokens = (text: string) => Math.ceil(text.length / 3);

/** The terms whisper's prompt will carry: highest priority first, as many as fit in `maxTokens` (estimated). */
export function whisperGlossaryTerms(terms: readonly VocabularyTerm[], maxTokens = 120): string[] {
  const picked: string[] = [];
  for (const t of terms) {
    if (picked.includes(t.term)) continue;
    if (estimateTokens(glossaryLine([...picked, t.term])) > maxTokens) break;
    picked.push(t.term);
  }
  return picked;
}

const glossaryLine = (terms: readonly string[]) => `Glossary: ${terms.join(", ")}.`;

/** `Glossary: a, b, c.`, the most important terms last (whisper weighs the end of the prompt most). */
export function whisperGlossaryPrompt(terms: readonly VocabularyTerm[], maxTokens = 120): string {
  const picked = whisperGlossaryTerms(terms, maxTokens);
  return picked.length ? glossaryLine([...picked].reverse()) : "";
}
