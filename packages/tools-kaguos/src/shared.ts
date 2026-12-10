import { z } from "zod";
import type { KaguosClient } from "./client.js";
import { KaguosError, likeTerm } from "./client.js";

/** Kagu OS counts days in Istanbul. */
export function todayInIstanbul(now: Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Istanbul" }).format(now);
}

export const DateString = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "a date as YYYY-MM-DD");
/** PostgREST returns numeric as a JSON number; accept a string too, to be safe. */
export const Numeric = z.union([z.number(), z.string()]).transform(Number);

export const ProjectRef = z
  .string()
  .trim()
  .min(2)
  .max(120)
  .describe("The project's name (as in Kagu OS, e.g. 'Sabrina Tourism') or its id");

const ProjectRow = z.object({ id: z.string(), name: z.string(), client: z.string().nullable(), status: z.string() });
export type ProjectRow = z.infer<typeof ProjectRow>;

function normalise(name: string): string {
  return name.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

/** Finds one project by id or name. Throws a plain message when none or several match. */
export async function resolveProject(client: KaguosClient, ref: string): Promise<ProjectRow> {
  const trimmed = ref.trim();
  if (z.uuid().safeParse(trimmed).success) {
    const [row] = await client.select("projects", ProjectRow, {
      filters: [{ column: "id", op: "eq", value: trimmed }],
      limit: 1,
    });
    if (!row) throw new KaguosError(`No Kagu OS project has the id ${trimmed}.`);
    return row;
  }

  const all = await client.select("projects", ProjectRow, {
    filters: [{ column: "is_demo", op: "eq", value: false }],
    order: [{ column: "name" }],
  });
  const wanted = normalise(trimmed);
  const exact = all.filter((p) => normalise(p.name) === wanted);
  if (exact.length === 1 && exact[0]) return exact[0];
  const partial = all.filter((p) => normalise(p.name).includes(wanted) || normalise(p.client ?? "") === wanted);
  if (partial.length === 1 && partial[0]) return partial[0];
  if (partial.length === 0) {
    throw new KaguosError(`No Kagu OS project matches "${likeTerm(trimmed)}". Use kaguos_projects to see the names.`);
  }
  throw new KaguosError(
    `Several Kagu OS projects match "${likeTerm(trimmed)}": ${partial.map((p) => p.name).join(", ")}. Say which one.`,
  );
}

const MemberRow = z.object({ id: z.uuid(), full_name: z.string().nullable() });
export type Member = { id: string; name: string };

/**
 * Finds one Kagu OS teammate by name ("Kemal", "kemal can", the full name) or id.
 * Reads only ids and names of team members, never client logins. Throws a plain
 * message when nobody or several people match, so a task is never assigned on a guess.
 */
export async function resolveMember(client: KaguosClient, ref: string): Promise<Member> {
  const trimmed = ref.trim();
  const rows = await client.select("profiles", MemberRow, {
    filters: [{ column: "kind", op: "eq", value: "member" }],
    order: [{ column: "full_name" }],
  });
  const members = rows.flatMap((r) => (r.full_name?.trim() ? [{ id: r.id, name: r.full_name.trim() }] : []));
  if (z.uuid().safeParse(trimmed).success) {
    const byId = members.find((m) => m.id === trimmed);
    if (!byId) throw new KaguosError(`No Kagu OS team member has the id ${trimmed}.`);
    return byId;
  }

  const wanted = normalise(trimmed);
  const exact = members.filter((m) => normalise(m.name) === wanted);
  if (exact.length === 1 && exact[0]) return exact[0];
  // "Kemal" for "Kemal Can Bayramoğlu": a whole word of the name first, then any part of it.
  const byWord = members.filter((m) => m.name.split(/\s+/).some((word) => normalise(word) === wanted));
  const partial = byWord.length > 0 ? byWord : members.filter((m) => wanted.length >= 3 && normalise(m.name).includes(wanted));
  if (partial.length === 1 && partial[0]) return partial[0];
  const names = (list: Member[]) => list.map((m) => m.name).join(", ");
  if (partial.length === 0) {
    throw new KaguosError(`Nobody on the Kagu OS team matches "${likeTerm(trimmed)}". The team is: ${names(members)}.`);
  }
  throw new KaguosError(`Several people on the Kagu OS team match "${likeTerm(trimmed)}": ${names(partial)}. Say which one.`);
}

export function clip(text: string | null, max: number): string | null {
  if (text === null) return null;
  return text.length > max ? `${text.slice(0, max)}…` : text;
}
