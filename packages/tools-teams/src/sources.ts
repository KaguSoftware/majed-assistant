/**
 * Where Teams data comes from. Each kind of data sits behind a small
 * interface, and the implementation is picked by the scopes the token really
 * has. If BAU IT later approves more permissions, that is a different pick,
 * not a rewrite.
 */
import { z } from "zod";
import { CHANNEL_POSTS_SCOPE } from "./config.js";
import { GraphClient, GraphError, idField } from "./graph.js";

// ── Shapes the tools return ─────────────────────────────────────────────────

export interface Assignment {
  class: string;
  title: string;
  /** Local due date and time, "2026-12-10T23:59", in `timeZone`. */
  due: string;
  timeZone: string;
}

export interface ActivityItem {
  source: "chat" | "channel" | "mail";
  /** The chat, or "Team › Channel", or the team named in a notification mail. */
  where: string;
  author: string;
  /** UTC instant. */
  at: string;
  text: string;
  fromProfessor: boolean;
  /** Set for notification mail, whose subject says it was a mention. */
  mention?: boolean;
}

export interface TeamFile {
  team: string;
  channel: string;
  name: string;
  sharedBy: string;
  modified: string;
  size: number;
  webUrl: string;
  /** Short-lived link used only to download for indexing. Never shown to a model. */
  downloadUrl?: string;
}

export interface Problem {
  part: string;
  message: string;
}

export interface Range {
  from: Date;
  to: Date;
}

// ── Interfaces ──────────────────────────────────────────────────────────────

export interface AssignmentsSource {
  list(range: Range, timeZone: string): Promise<Assignment[]>;
}

export interface ActivitySource {
  readonly name: string;
  /** `problems` names the parts that could not be read while the rest still answered. */
  list(since: Date, ctx: ActivityContext): Promise<{ items: ActivityItem[]; problems: Problem[] }>;
}

export interface ActivityContext {
  isProfessor(name: string): boolean;
  /** Only teams of the current term. */
  teams(): Promise<Array<{ id: string; displayName: string }>>;
  me(): Promise<{ id: string; displayName: string }>;
}

export interface FilesSource {
  list(filter: { team?: string; channel?: string }, ctx: Pick<ActivityContext, "teams">): Promise<{ files: TeamFile[]; problems: Problem[] }>;
}

// ── Text helpers ────────────────────────────────────────────────────────────

const ENTITIES: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", "&nbsp;": " " };

export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<\/(p|div|li|tr|h\d)>|<br\s*\/?>/gi, "\n")
    .replace(/<[^>]*>/g, "")
    .replace(/&(amp|lt|gt|quot|#39|nbsp);/g, (e) => ENTITIES[e] ?? e)
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n+/g, "\n")
    .trim();
}

const MAX_TEXT = 600;
const clip = (text: string): string => (text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT - 1)}…` : text);

// ── Assignments: from the calendar ──────────────────────────────────────────

const EventSchema = z.object({
  subject: z.string().nullish(),
  bodyPreview: z.string().nullish(),
  organizer: z.object({ emailAddress: z.object({ name: z.string().nullish(), address: z.string().nullish() }) }).nullish(),
  end: z.object({ dateTime: z.string(), timeZone: z.string().optional() }),
});

/** Teams puts this sentence at the start of the body of every assignment event it adds to the calendar. */
const ASSIGNMENT_MARKER = /you have a microsoft teams assignment due/i;

/**
 * EduAssignments.* needs admin approval, but Teams already puts every
 * assignment in Majed's Outlook calendar: the organizer is the class team,
 * the event ends at the due time and the body says so. Needs Calendars.Read.
 */
export class CalendarAssignments implements AssignmentsSource {
  constructor(private readonly graph: GraphClient) {}

  async list(range: Range, timeZone: string): Promise<Assignment[]> {
    const events = await this.graph.list("/me/calendarView", EventSchema, {
      query: { startDateTime: range.from.toISOString(), endDateTime: range.to.toISOString(), $select: "subject,organizer,end,bodyPreview", $top: 100 },
      headers: { Prefer: `outlook.timezone="${timeZone}", outlook.body-content-type="text"` },
      maxPages: 3,
    });
    const seen = new Set<string>();
    const out: Assignment[] = [];
    for (const event of events) {
      if (!ASSIGNMENT_MARKER.test(event.bodyPreview ?? "")) continue;
      const className = event.organizer?.emailAddress.name?.trim();
      const title = event.subject?.trim();
      if (!className || !title) continue;
      const due = event.end.dateTime.slice(0, 16);
      const key = `${className}|${title}|${due}`.toLowerCase();
      // The same assignment arrives as an event and again as an invitation.
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ class: className, title, due, timeZone });
    }
    return out.sort((a, b) => a.due.localeCompare(b.due) || a.class.localeCompare(b.class));
  }
}

// ── Activity ────────────────────────────────────────────────────────────────

const ChatSchema = z.object({
  id: idField,
  topic: z.string().nullish(),
  lastMessagePreview: z.object({ createdDateTime: z.string() }).nullish(),
  members: z.array(z.object({ displayName: z.string().nullish(), userId: z.string().nullish() })).optional(),
});

const MessageSchema = z.object({
  id: z.string(),
  messageType: z.string().optional(),
  createdDateTime: z.string(),
  deletedDateTime: z.string().nullish(),
  from: z.object({ user: z.object({ id: z.string().nullish(), displayName: z.string().nullish() }).nullish() }).nullish(),
  body: z.object({ contentType: z.string().optional(), content: z.string().nullish() }).nullish(),
});
type Message = z.infer<typeof MessageSchema>;

function toItem(source: "chat" | "channel", where: string, m: Message, ctx: ActivityContext, since: Date, meId: string): ActivityItem | undefined {
  if (m.messageType !== undefined && m.messageType !== "message") return undefined;
  if (m.deletedDateTime) return undefined;
  const at = new Date(m.createdDateTime);
  if (!(at >= since)) return undefined;
  if (m.from?.user?.id && m.from.user.id === meId) return undefined;
  const author = m.from?.user?.displayName?.trim() || "unknown";
  const raw = m.body?.content ?? "";
  const text = (m.body?.contentType === "html" ? htmlToText(raw) : raw).trim();
  if (!text) return undefined;
  return { source, where, author, at: at.toISOString(), text: clip(text), fromProfessor: ctx.isProfessor(author) };
}

/** Chats: needs Chat.Read. */
export class ChatActivity implements ActivitySource {
  readonly name = "chats";
  constructor(private readonly graph: GraphClient) {}

  async list(since: Date, ctx: ActivityContext): Promise<{ items: ActivityItem[]; problems: Problem[] }> {
    const me = await ctx.me();
    const chats = await this.graph.list("/me/chats", ChatSchema, { query: { $expand: "members", $top: 50 }, maxPages: 2 });
    const recent = chats.filter((c) => c.lastMessagePreview && new Date(c.lastMessagePreview.createdDateTime) >= since).slice(0, 15);
    const problems: Problem[] = [];
    // One unreadable chat must not hide the others.
    const lists = await Promise.all(
      recent.map(async (chat): Promise<ActivityItem[]> => {
        const where = chatLabel(chat, me.id);
        try {
          const messages = await this.graph.list(`/chats/${encodeURIComponent(chat.id)}/messages`, MessageSchema, { query: { $top: 30 }, maxPages: 1 });
          return messages.flatMap((m) => toItem("chat", where, m, ctx, since, me.id) ?? []);
        } catch (error) {
          problems.push({ part: `chat: ${where}`, message: describe(error) });
          return [];
        }
      }),
    );
    return { items: lists.flat(), problems };
  }
}

export function chatLabel(chat: z.infer<typeof ChatSchema>, meId: string): string {
  if (chat.topic?.trim()) return chat.topic.trim();
  const others = (chat.members ?? []).filter((m) => m.userId !== meId).map((m) => m.displayName?.trim()).filter(Boolean);
  return others.length ? others.slice(0, 4).join(", ") : "chat";
}

const ChannelSchema = z.object({ id: idField, displayName: z.string() });

/** Channel posts, in full: needs ChannelMessage.Read.All, which BAU IT has to approve. */
export class ChannelActivity implements ActivitySource {
  readonly name = "channel posts";
  constructor(private readonly graph: GraphClient) {}

  async list(since: Date, ctx: ActivityContext): Promise<{ items: ActivityItem[]; problems: Problem[] }> {
    const me = await ctx.me();
    const teams = await ctx.teams();
    const problems: Problem[] = [];
    // One unreadable team or channel must not hide the others.
    const lists = await Promise.all(
      teams.map(async (team) => {
        let channels: Array<z.infer<typeof ChannelSchema>>;
        try {
          channels = await this.graph.list(`/teams/${encodeURIComponent(team.id)}/channels`, ChannelSchema, { maxPages: 1 });
        } catch (error) {
          problems.push({ part: team.displayName, message: describe(error) });
          return [];
        }
        const perChannel = await Promise.all(
          channels.map(async (channel): Promise<ActivityItem[]> => {
            const where = `${team.displayName} › ${channel.displayName}`;
            try {
              const messages = await this.graph.list(
                `/teams/${encodeURIComponent(team.id)}/channels/${encodeURIComponent(channel.id)}/messages`,
                MessageSchema,
                { query: { $top: 30 }, maxPages: 1 },
              );
              return messages.flatMap((m) => toItem("channel", where, m, ctx, since, me.id) ?? []);
            } catch (error) {
              problems.push({ part: where, message: describe(error) });
              return [];
            }
          }),
        );
        return perChannel.flat();
      }),
    );
    return { items: lists.flat(), problems };
  }
}

const MailSchema = z.object({
  subject: z.string().nullish(),
  receivedDateTime: z.string(),
  bodyPreview: z.string().nullish(),
  internetMessageId: z.string().nullish(),
});

/** Teams' own "missed activity" notification mail, which Teams sends for mentions and messages you missed. */
export const TEAMS_NOTIFICATION_SENDER = "no-reply@teams.mail.microsoft";
const NOTIFICATION_SUBJECT = /^(.+?) (mentioned|replied to|sent a message in|sent a message to|sent a message|replied) ?(.*)$/i;

/**
 * Fallback for channel posts, from Mail.Read. It only covers mentions and
 * posts Teams chose to email about, so the tool reports it as partial.
 */
export class MailActivity implements ActivitySource {
  readonly name = "missed-activity mail";
  constructor(private readonly graph: GraphClient) {}

  async list(since: Date, ctx: ActivityContext): Promise<{ items: ActivityItem[]; problems: Problem[] }> {
    const mails = await this.graph.list("/me/messages", MailSchema, {
      query: {
        // Graph wants the $orderby property first in $filter.
        $filter: `receivedDateTime ge ${since.toISOString()} and from/emailAddress/address eq '${TEAMS_NOTIFICATION_SENDER}'`,
        $select: "subject,receivedDateTime,bodyPreview,internetMessageId",
        $orderby: "receivedDateTime desc",
        $top: 50,
      },
      maxPages: 1,
    });
    const items = mails.flatMap((mail): ActivityItem[] => {
      if (!(new Date(mail.receivedDateTime) >= since)) return [];
      // Only Teams' own notification mail counts, whatever the sender filter returned.
      if (mail.internetMessageId && !mail.internetMessageId.includes("TeamsMissedActivityEmail")) return [];
      const match = NOTIFICATION_SUBJECT.exec(mail.subject?.trim() ?? "");
      if (!match) return [];
      const author = match[1]!.trim();
      const verb = match[2]!.toLowerCase();
      return [
        {
          source: "mail",
          where: (match[3] ?? "").trim() || "Teams",
          author,
          at: new Date(mail.receivedDateTime).toISOString(),
          text: clip((mail.bodyPreview ?? "").trim() || mail.subject!.trim()),
          fromProfessor: ctx.isProfessor(author),
          ...(verb === "mentioned" ? { mention: true } : {}),
        },
      ];
    });
    return { items, problems: [] };
  }
}

// ── Files ───────────────────────────────────────────────────────────────────

const FilesFolderSchema = z.object({ id: z.string(), parentReference: z.object({ driveId: idField }) });
const ItemSchema = z.object({
  id: z.string(),
  name: z.string(),
  size: z.number().optional(),
  webUrl: z.string().optional(),
  lastModifiedDateTime: z.string().optional(),
  file: z.unknown().optional(),
  createdBy: z.object({ user: z.object({ displayName: z.string().nullish() }).nullish() }).nullish(),
  "@microsoft.graph.downloadUrl": z.string().optional(),
});

/** Files in channel folders: Team.ReadBasic.All, Channel.ReadBasic.All and Files.Read.All (Microsoft's least-privileged set for filesFolder). */
export class ChannelFiles implements FilesSource {
  constructor(private readonly graph: GraphClient) {}

  async list(filter: { team?: string; channel?: string }, ctx: Pick<ActivityContext, "teams">): Promise<{ files: TeamFile[]; problems: Problem[] }> {
    const wantTeam = filter.team?.toLowerCase();
    const wantChannel = filter.channel?.toLowerCase();
    const teams = (await ctx.teams()).filter((t) => !wantTeam || t.displayName.toLowerCase().includes(wantTeam));
    const problems: Problem[] = [];
    const lists = await Promise.all(
      teams.map(async (team) => {
        let channels: Array<z.infer<typeof ChannelSchema>>;
        try {
          channels = (await this.graph.list(`/teams/${encodeURIComponent(team.id)}/channels`, ChannelSchema, { maxPages: 1 })).filter(
            (c) => !wantChannel || c.displayName.toLowerCase().includes(wantChannel),
          );
        } catch (error) {
          problems.push({ part: team.displayName, message: describe(error) });
          return [];
        }
        const perChannel = await Promise.all(
          channels.map(async (channel): Promise<TeamFile[]> => {
            try {
              const folder = await this.graph.get(
                `/teams/${encodeURIComponent(team.id)}/channels/${encodeURIComponent(channel.id)}/filesFolder`,
                FilesFolderSchema,
              );
              const items = await this.graph.list(
                `/drives/${encodeURIComponent(folder.parentReference.driveId)}/items/${encodeURIComponent(folder.id)}/children`,
                ItemSchema,
                { query: { $top: 100 }, maxPages: 2 },
              );
              return items
                .filter((i) => i.file !== undefined)
                .map((i) => ({
                  team: team.displayName,
                  channel: channel.displayName,
                  name: i.name,
                  sharedBy: i.createdBy?.user?.displayName?.trim() || "unknown",
                  modified: i.lastModifiedDateTime ?? "",
                  size: i.size ?? 0,
                  webUrl: i.webUrl ?? "",
                  ...(i["@microsoft.graph.downloadUrl"] ? { downloadUrl: i["@microsoft.graph.downloadUrl"] } : {}),
                }));
            } catch (error) {
              problems.push({ part: `${team.displayName} › ${channel.displayName}`, message: describe(error) });
              return [];
            }
          }),
        );
        return perChannel.flat();
      }),
    );
    return { files: lists.flat(), problems };
  }
}

export function describe(error: unknown): string {
  if (error instanceof GraphError) return error.message;
  return error instanceof Error ? error.message.slice(0, 200) : "Teams failed.";
}

// ── Choosing by scope ───────────────────────────────────────────────────────

export interface ActivityPlan {
  sources: ActivitySource[];
  /** What the answer covers, so a quiet day is not mistaken for full coverage. */
  channels: "full" | "partial" | "none";
  notes: string[];
}

/** Picks the activity sources the token's scopes allow. Never throws for a missing scope. */
export function planActivity(graph: GraphClient, scopes: ReadonlySet<string>): ActivityPlan {
  const has = (scope: string) => scopes.has(scope.toLowerCase());
  const sources: ActivitySource[] = [];
  const notes: string[] = [];
  let channels: ActivityPlan["channels"] = "none";
  if (has("Chat.Read")) sources.push(new ChatActivity(graph));
  else notes.push("Chats are not available: Chat.Read was not granted.");
  if (has(CHANNEL_POSTS_SCOPE)) {
    sources.push(new ChannelActivity(graph));
    channels = "full";
  } else if (has("Mail.Read")) {
    sources.push(new MailActivity(graph));
    channels = "partial";
    notes.push(
      "Channel coverage is partial: only mentions and posts Teams sent a missed-activity email about. " +
        "Seeing every channel post needs BAU IT to approve ChannelMessage.Read.All.",
    );
  } else {
    notes.push("Channel posts are not available: neither ChannelMessage.Read.All nor Mail.Read was granted.");
  }
  return { sources, channels, notes };
}
