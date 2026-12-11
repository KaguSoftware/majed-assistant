/**
 * Words Majed uses that the models would not know, or that speech-to-text gets wrong: "Kagu OS" came through
 * as "cargo OS" and "Google OS" on 11 Dec, and a Kagu OS code task never went out. They live in
 * `prompts/terms.json`. Each term goes into the system prompt, and the phrases speech mishears it as are
 * replaced in what the model is sent (never in the stored request).
 */
import { readFile } from "node:fs/promises";
import type { DoctorCheck } from "@assistant/mcp-server";
import { z } from "zod";

export const TermSchema = z.object({
  /** How it is written: "Kagu OS". */
  term: z.string().trim().min(1).max(60),
  /** One short sentence for the model. */
  means: z.string().trim().min(1).max(300),
  /** What speech-to-text writes instead. Replaced as whole words, ignoring case: only phrases that never mean anything else. */
  heardAs: z.array(z.string().trim().min(2).max(60)).max(20).optional(),
  /** The code-task repo it is about, for "send Claude a task on Kagu OS". */
  repo: z.string().regex(/^[a-z0-9][a-z0-9-]{0,40}$/).optional(),
});
export type Term = z.infer<typeof TermSchema>;

const TermsFileSchema = z.object({ terms: z.array(TermSchema).max(100) });

/** A missing file is no terms. A broken one is no terms plus what is wrong, for the doctor: it never stops the brain. */
export async function loadTerms(file: string): Promise<{ terms: Term[]; problem?: string }> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch {
    return { terms: [] };
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { terms: [], problem: `${file} is not valid JSON` };
  }
  const parsed = TermsFileSchema.safeParse(json);
  if (!parsed.success) return { terms: [], problem: `${file}: ${parsed.error.issues[0]?.path.join(".")} ${parsed.error.issues[0]?.message}` };
  return { terms: parsed.data.terms };
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** "cargo OS" → "Kagu OS". Whole words only, any case, any spacing between the words. */
export function fixHeardTerms(text: string, terms: readonly Term[]): string {
  let out = text;
  for (const { term, heardAs } of terms) {
    for (const heard of heardAs ?? []) {
      const pattern = heard.split(/\s+/).map(escape).join("\\s+");
      out = out.replace(new RegExp(`(?<![\\p{L}\\p{N}])${pattern}(?![\\p{L}\\p{N}])`, "giu"), term);
    }
  }
  return out;
}

/** The system prompt section. Empty without terms. */
export function termsSection(terms: readonly Term[]): string {
  if (terms.length === 0) return "";
  const line = (t: Term) => {
    const parts = [`- ${t.term}: ${t.means.replace(/\.$/, "")}.`];
    if (t.heardAs?.length) parts.push(`Speech-to-text may write it as ${t.heardAs.map((h) => `"${h}"`).join(" or ")}.`);
    if (t.repo) parts.push(`Its code repo is ${t.repo}.`);
    return parts.join(" ");
  };
  return ["## Words Majed uses", "", ...terms.map(line)].join("\n");
}

export function termsCheck(loaded: { terms: Term[]; problem?: string }): DoctorCheck {
  return {
    name: "terms",
    run: async () =>
      loaded.problem ? { status: "fail", detail: `${loaded.problem}. No terms are used until it is fixed.` } : { status: "ok", detail: `${loaded.terms.length} terms` },
  };
}
