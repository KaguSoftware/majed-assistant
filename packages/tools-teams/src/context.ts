import type { HostServices } from "@assistant/mcp-server";
import { z } from "zod";
import { currentTerm, PROFESSORS_ENV, TERM_ENV, TIMEZONE_ENV, DEFAULT_TIMEZONE } from "./config.js";
import { GraphClient, idField } from "./graph.js";
import { isValidTimeZone } from "./time.js";
import type { ActivityContext } from "./sources.js";

const TeamSchema = z.object({ id: idField, displayName: z.string() });
const MeSchema = z.object({ id: z.string(), displayName: z.string().nullish() });

export function timeZoneOf(host: Pick<HostServices, "env">): string {
  const tz = host.env(TIMEZONE_ENV);
  return tz && isValidTimeZone(tz) ? tz : DEFAULT_TIMEZONE;
}

export function professorsOf(host: Pick<HostServices, "env">): string[] {
  return (host.env(PROFESSORS_ENV) ?? "").split(",").map((n) => n.trim().toLowerCase()).filter(Boolean);
}

/**
 * Majed is in about 80 teams going back to 2023/24. By default only teams of
 * the current term count, so answers are not drowned in old classes.
 */
export function createContext(host: Pick<HostServices, "env" | "now">, graph: GraphClient): ActivityContext & { allTeams(): Promise<Array<{ id: string; displayName: string }>>; term(): string } {
  const tz = timeZoneOf(host);
  const professors = new Set(professorsOf(host));
  let teams: Promise<Array<{ id: string; displayName: string }>> | undefined;
  let me: Promise<{ id: string; displayName: string }> | undefined;
  const term = () => host.env(TERM_ENV)?.trim() || currentTerm(host.now(), tz);
  const allTeams = () => (teams ??= graph.list("/me/joinedTeams", TeamSchema, { maxPages: 5 }));
  return {
    isProfessor: (name) => professors.has(name.trim().toLowerCase()),
    allTeams,
    term,
    teams: async () => {
      const t = term();
      return (await allTeams()).filter((team) => team.displayName.includes(t));
    },
    me: () => (me ??= graph.get("/me", MeSchema, { query: { $select: "id,displayName" } }).then((m) => ({ id: m.id, displayName: m.displayName ?? "" }))),
  };
}
