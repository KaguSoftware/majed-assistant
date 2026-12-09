/**
 * The people directory: who "Parsa" or "my girlfriend" is, and which WhatsApp
 * chat and email belong to them. It lives in `assistant.people` in the Kagu OS
 * Supabase project (apps/brain/sql/0003_people.sql), Majed edits it in the
 * panel, and the brain reads it with his own session, never the service role.
 * It holds names and addresses only, never message text.
 */
import type { DoctorCheck, DoctorResult, HostServices } from "@assistant/mcp-server";
import { z } from "zod";

export const PersonSchema = z.object({
  id: z.string().min(1),
  /** The full name first, then nicknames and other spellings. */
  names: z.array(z.string().trim().min(1).max(100)).min(1).max(20),
  /** "girlfriend", "business partner", "accountant". */
  relation: z.string().trim().max(100).nullish(),
  /** The WhatsApp chat name or JID. */
  whatsapp: z.string().trim().max(200).nullish(),
  emails: z.array(z.string().trim().max(200)).max(10).nullish(),
});
export type Person = z.infer<typeof PersonSchema>;

export interface PeopleSource {
  list(): Promise<Person[]>;
  /** One line for `pnpm run doctor`. */
  check(): Promise<DoctorResult>;
}

/** A fixed list, for tests and the eval world. */
export function staticPeople(people: Person[]): PeopleSource {
  const parsed = z.array(PersonSchema).parse(people);
  return {
    list: async () => parsed,
    check: async () => ({ status: "ok", detail: `${parsed.length} people` }),
  };
}

const TIMEOUT_MS = 3_000;
export const PEOPLE_MIGRATION = "apps/brain/sql/0003_people.sql";

/**
 * Reads `assistant.people` through PostgREST as Majed, every time it is asked. The brain keeps the one
 * cache and the last good list; a failed read throws so it knows the load failed.
 */
export function supabasePeople(options: {
  url: string;
  anonKey: string;
  kaguos: HostServices["kaguos"];
  fetch?: typeof fetch;
}): PeopleSource {
  const doFetch = options.fetch ?? fetch;

  async function load(): Promise<Person[]> {
    const response = await doFetch(`${options.url}/rest/v1/people?select=id,names,relation,whatsapp,emails&order=updated_at.desc&limit=500`, {
      headers: {
        apikey: options.anonKey,
        authorization: `Bearer ${await options.kaguos.accessToken()}`,
        "accept-profile": "assistant",
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      // PostgREST answers 404, or PGRST205 / 42P01, while the table does not exist yet.
      if (response.status === 404 || /PGRST205|42P01/.test(body)) throw new MissingTableError();
      throw new Error(`people directory: Supabase returned ${response.status}`);
    }
    return parsePeople(await response.json());
  }

  return {
    async list() {
      try {
        return await load();
      } catch (error) {
        // The table not being there yet is a real, empty directory; anything else is a failed load.
        if (error instanceof MissingTableError) return [];
        throw error;
      }
    },
    async check() {
      try {
        const people = await load();
        return people.length > 0
          ? { status: "ok", detail: `${people.length} people` }
          : { status: "skip", detail: "WARNING: the people directory is empty, so names like \"my girlfriend\" are not looked up", fix: "Add people in the Kagu OS panel: names, nicknames, WhatsApp chat, email" };
      } catch (error) {
        if (error instanceof MissingTableError) {
          return { status: "skip", detail: "WARNING: the people directory table does not exist yet", fix: `Apply ${PEOPLE_MIGRATION} in the Kagu OS project's SQL editor, then add people in the panel` };
        }
        return { status: "fail", detail: (error instanceof Error ? error.message : String(error)).slice(0, 200), fix: "Check the Kagu OS sign-in: pnpm login" };
      }
    },
  };
}

class MissingTableError extends Error {
  constructor() {
    super("people directory: the table assistant.people does not exist yet");
  }
}

/** Keeps every row that passes the schema; one bad row never throws the whole directory away. */
export function parsePeople(rows: unknown): Person[] {
  if (!Array.isArray(rows)) throw new Error("people directory: Supabase did not return a list");
  return rows.flatMap((row) => {
    const parsed = PersonSchema.safeParse(row);
    return parsed.success ? [parsed.data] : [];
  });
}

/** The `pnpm run doctor` line. Skipped when Kagu OS is not configured, since the directory lives there. */
export function peopleCheck(source: PeopleSource | undefined): DoctorCheck {
  return {
    name: "people directory",
    run: async () =>
      source ? source.check() : { status: "skip", detail: "Needs KAGUOS_SUPABASE_URL and KAGUOS_SUPABASE_ANON_KEY" },
  };
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Names that are also everyday English words. They count only when written as a name (capitalised, not the
 * first word of a sentence) or right after a word like "to" or "with": "Can you add a note" is not about Can.
 */
const COMMON_WORDS = new Set(
  "can will may mark bill rose grace hope joy june april august sunny sky art max jack faith summer amber pat ray dawn eve iris lily ruby page chase hunter guy frank miles win deniz".split(" "),
);
// Words after which a name is who the action is for: "reply to Kemal", "email Parsa", "with Leyla".
const TARGET_BEFORE = "(?:to|with|from|for|tell|message|text|email|mail|call|ask|remind|invite|cc|ping|answer|reply to|write to|send to)\\s+(?:my\\s+)?";
// After the name: "Kemal's", or a Turkish suffix after an apostrophe, "Kemal'e".
const TARGET_AFTER = "(?:'s|’s|['’][\\p{L}]{1,5})";

function nameRegex(term: string): RegExp {
  return new RegExp(`(?<![\\p{L}\\p{N}])${escape(term)}(?![\\p{L}\\p{N}])`, "giu");
}

interface Mention {
  /** Said as the person the action is for, not just somewhere in the message. */
  target: boolean;
}

/** Every place `term` is used as a name in `text`. */
function mentionsOf(text: string, term: string): Mention[] {
  const common = COMMON_WORDS.has(term.toLowerCase());
  const found: Mention[] = [];
  for (const m of text.matchAll(nameRegex(term))) {
    const before = text.slice(0, m.index);
    const after = text.slice(m.index + m[0].length);
    const target = new RegExp(`${TARGET_BEFORE}$`, "iu").test(before) || new RegExp(`^${TARGET_AFTER}`, "iu").test(after);
    if (common && !target) {
      const capitalised = /^\p{Lu}/u.test(m[0]);
      const sentenceStart = /(?:^|[.!?؟:\n]\s*)$/u.test(before);
      if (!capitalised || sentenceStart) continue;
    }
    found.push({ target });
  }
  return found;
}

/** `name` is written in `text` as who an action is for: "reply to Nora", "email Nora", "Nora's". */
export function namedAsTarget(text: string, name: string): boolean {
  return mentionsOf(text, name).some((m) => m.target);
}

export interface PeopleMatch {
  /** Everyone the message names, once each. */
  matched: Person[];
  /** A word that fits more than one person, said as the one the action is for, with nothing else to tell them apart. */
  ambiguous: Array<{ term: string; people: Person[] }>;
}

/**
 * Who the message talks about. Pass only what Majed asks, not text he dictates. "Reply to Parsa" with two
 * Parsas in the directory is ambiguous; "Reply to Parsa Mansouri" is not, because only one has that name.
 */
export function findPeople(text: string, people: readonly Person[]): PeopleMatch {
  const hits = new Map<Person, Map<string, boolean>>();
  for (const person of people) {
    const terms = [...person.names, ...(person.relation ? [person.relation] : [])];
    const found = new Map<string, boolean>();
    for (const t of terms) {
      if (t.length < 2) continue;
      const mentions = mentionsOf(text, t);
      if (mentions.length > 0) found.set(t.toLowerCase(), mentions.some((m) => m.target) || (found.get(t.toLowerCase()) ?? false));
    }
    if (found.size > 0) hits.set(person, found);
  }
  const byTerm = new Map<string, Person[]>();
  for (const [person, terms] of hits) for (const term of terms.keys()) byTerm.set(term, [...(byTerm.get(term) ?? []), person]);
  // A person named by a word that fits only them is pinned down.
  const pinned = new Set([...hits].filter(([, terms]) => [...terms.keys()].some((t) => byTerm.get(t)?.length === 1)).map(([p]) => p));
  const ambiguous: PeopleMatch["ambiguous"] = [];
  const dropped = new Set<Person>();
  for (const [term, candidates] of byTerm) {
    if (candidates.length < 2) continue;
    const sure = candidates.filter((p) => pinned.has(p));
    const targeted = candidates.some((p) => hits.get(p)?.get(term) === true);
    if (sure.length === 0) {
      if (targeted) ambiguous.push({ term, people: candidates });
    } else {
      // "Parsa Mansouri ... Parsa": the shared word belongs to the one already named in full.
      for (const p of candidates) if (!pinned.has(p)) dropped.add(p);
    }
  }
  return { matched: [...hits.keys()].filter((p) => !dropped.has(p)), ambiguous };
}

/** One line for the context packet. Brackets are removed so a name cannot end the note early. */
export function describePerson(person: Person): string {
  const clean = (s: string) => s.replace(/[[\]]/g, "");
  const [name, ...aka] = person.names.map(clean);
  const parts = [`${name}${aka.length ? ` (also ${aka.join(", ")})` : ""}`];
  if (person.relation) parts.push(`Majed's ${clean(person.relation)}`);
  if (person.whatsapp) parts.push(`WhatsApp chat: ${clean(person.whatsapp)}`);
  if (person.emails?.length) parts.push(`email: ${person.emails.map(clean).join(", ")}`);
  return parts.join("; ");
}
