import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { z } from "zod";

// Own copy of the vocabulary contract for this package. packages/voice/src/vocabulary.ts will replace it.
/** The contract's rules, as strict as the helper's and the brain's readers: they reject the whole file otherwise. */
export const VocabularyTermSchema = z.object({
  term: z.string().min(1),
  /** At least one lowercase spoken form. */
  spoken: z.array(z.string().min(1).refine((v) => v === v.toLowerCase(), "spoken forms are lowercase")).min(1),
  heardAs: z.array(z.string()),
  source: z.enum(["repo", "branch", "pr", "person", "terms", "manual"]),
  priority: z.number().int().min(0).max(100),
});
export type VocabularyTerm = z.infer<typeof VocabularyTermSchema>;

export const VocabularySchema = z.object({
  version: z.literal(1),
  generatedAt: z.iso.datetime({ offset: true }),
  terms: z.array(VocabularyTermSchema),
});
export type Vocabulary = z.infer<typeof VocabularySchema>;

/** How the sources take turns, so any prefix of the list is a fair mix: glossary, repo, glossary, person, repo, ... */
export const INTERLEAVE: readonly VocabularyTerm["source"][] = ["terms", "repo", "terms", "person", "repo", "terms", "branch", "repo", "terms", "pr"];

const rankKey = (term: string) => createHash("sha256").update(term).digest("hex");

/**
 * The one order every engine uses, most important first. Within a source the terms carry no importance of their own
 * (the source gives them all the same priority), so they are ranked by a hash of the term: neither alphabetical nor
 * influenced by what the script says. The sources then take turns in the INTERLEAVE pattern, skipping a source that has
 * run out. "manual" terms, if any, go last. Each engine takes as many as its own limit allows from the front.
 */
export function orderVocabulary(terms: readonly VocabularyTerm[]): VocabularyTerm[] {
  const queues = new Map<string, VocabularyTerm[]>();
  for (const t of [...terms].sort((a, b) => (rankKey(a.term) < rankKey(b.term) ? -1 : 1))) queues.set(t.source, [...(queues.get(t.source) ?? []), t]);
  const out: VocabularyTerm[] = [];
  const remaining = () => [...queues.values()].reduce((n, q) => n + q.length, 0);
  while (remaining() > 0) {
    let took = false;
    for (const source of INTERLEAVE) {
      const next = queues.get(source)?.shift();
      if (next) {
        out.push(next);
        took = true;
      }
    }
    if (!took) {
      for (const q of queues.values()) out.push(...q.splice(0));
    }
  }
  return out;
}

/** Reads the file and returns the terms in the shared order. */
export async function loadVocabulary(path: string): Promise<VocabularyTerm[]> {
  return orderVocabulary(VocabularySchema.parse(JSON.parse(await readFile(path, "utf8"))).terms);
}

/** Every "+" variant is handed the front of the same order, this many terms; each engine then applies its own limit. */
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

/** A term from the list made safe to hand to an engine's prompt or hotword list: control characters out, 60 characters at most. */
export function cleanVocabularyTerm(term: string): string {
  return term.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 60);
}
