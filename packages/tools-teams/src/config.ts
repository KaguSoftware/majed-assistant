import { z } from "zod";

/** Environment variable names (values live in .env.local, never in code). */
export const CLIENT_ID_ENV = "TEAMS_CLIENT_ID";
export const TENANT_ID_ENV = "TEAMS_TENANT_ID";
/** Comma-separated display names of Majed's professors, used to mark their posts. */
export const PROFESSORS_ENV = "TEAMS_PROFESSORS";
/** The academic term class teams end with, e.g. "26/27". Default: worked out from the date. */
export const TERM_ENV = "TEAMS_TERM";
/** Where downloaded course files go. Default: <dataDir>/teams-files */
export const FILES_DIR_ENV = "TEAMS_FILES_DIR";
export const TIMEZONE_ENV = "ASSISTANT_TIMEZONE";
export const DEFAULT_TIMEZONE = "Europe/Istanbul";

/** Keychain entry names. Only the refresh token is secret; the others are findings from the last sign-in. */
export const REFRESH_TOKEN_SECRET = "teams_refresh_token";
export const GRANTED_SCOPES_SECRET = "teams_granted_scopes";
export const CAPABILITIES_SECRET = "teams_capabilities";

/**
 * Delegated scopes that need no admin approval (checked on Microsoft Learn,
 * 6 Dec 2026). EduAssignments.* and ChannelMessage.Read.All are left out on
 * purpose: Microsoft requires admin consent for them.
 */
export const BASE_SCOPES = [
  "offline_access",
  "User.Read",
  "Chat.Read",
  "Calendars.Read",
  "Mail.Read",
  "Files.Read.All",
  "Team.ReadBasic.All",
  "Channel.ReadBasic.All",
] as const;
/** Needs BAU IT approval. Only requested with `--channel-posts`. */
export const CHANNEL_POSTS_SCOPE = "ChannelMessage.Read.All";
/** Only requested with `--send`, so a first sign-in can never post anything. */
export const CHAT_SEND_SCOPE = "ChatMessage.Send";
export const CHANNEL_SEND_SCOPE = "ChannelMessage.Send";

export const CAPABILITIES = ["chats", "assignments", "files", "mail", "channel_posts"] as const;
export const CapabilitySchema = z.enum(CAPABILITIES);
export type Capability = z.infer<typeof CapabilitySchema>;

export const CapabilityReportSchema = z.partialRecord(
  CapabilitySchema,
  z.object({ status: z.enum(["works", "blocked"]), code: z.string().max(100).optional() }),
);
export type CapabilityReport = z.infer<typeof CapabilityReportSchema>;

export const CAPABILITY_LABEL: Record<Capability, string> = {
  chats: "chats",
  assignments: "assignments (calendar)",
  files: "files",
  mail: "mail (missed-activity)",
  channel_posts: "channel posts",
};

/** The academic term an `August to July` year belongs to, as class teams write it: "26/27". */
export function currentTerm(now: Date, tz: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "numeric" }).formatToParts(now);
  const year = Number(parts.find((p) => p.type === "year")?.value);
  const month = Number(parts.find((p) => p.type === "month")?.value);
  const start = month >= 8 ? year : year - 1;
  const two = (n: number) => String(n % 100).padStart(2, "0");
  return `${two(start)}/${two(start + 1)}`;
}
