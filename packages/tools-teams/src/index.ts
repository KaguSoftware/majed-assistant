import {
  defineDraftTool,
  defineReadTool,
  sinceBeforeUntil,
  TimeWindowShape,
  WINDOW_ORDER,
  type DoctorCheck,
  type HostServices,
  type ToolPackage,
  type ToolPackageFactory,
} from "@assistant/mcp-server";
import { z } from "zod";
import { registrationFrom, TeamsAuth, TeamsAuthError } from "./auth.js";
import {
  CAPABILITIES_SECRET,
  CAPABILITY_LABEL,
  CapabilityReportSchema,
  CHANNEL_SEND_SCOPE,
  CHAT_SEND_SCOPE,
  CLIENT_ID_ENV,
  REFRESH_TOKEN_SECRET,
  TENANT_ID_ENV,
} from "./config.js";
import { createContext, timeZoneOf } from "./context.js";
import { GraphClient, idField } from "./graph.js";
import {
  CalendarAssignments,
  chatLabel,
  ChannelFiles,
  describe,
  planActivity,
  type ActivityItem,
  type AssignmentsSource,
  type FilesSource,
  type Problem,
} from "./sources.js";
import { addDays, formatDate, isoWeekday, localDate, parseDate, startOfDay } from "./time.js";

export { syncCourseFiles } from "./files-sync.js";

const DateField = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "use YYYY-MM-DD");
const ProblemSchema = z.object({ part: z.string(), message: z.string() });

const SendTargetSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("chat"), chatId: idField, label: z.string().min(1).max(200) }),
  z.object({ kind: z.literal("channel"), teamId: idField, channelId: idField, label: z.string().min(1).max(300) }),
]);
const DraftPayloadSchema = z.object({ target: SendTargetSchema, text: z.string().min(1).max(10_000) });

const ChatListSchema = z.object({
  id: idField,
  topic: z.string().nullish(),
  members: z.array(z.object({ displayName: z.string().nullish(), userId: z.string().nullish() })).optional(),
});
const ChannelListSchema = z.object({ id: idField, displayName: z.string() });
const SentSchema = z.object({ id: z.string() });

export interface TeamsOptions {
  assignments?: AssignmentsSource;
  files?: FilesSource;
}

/** How far back teams_activity reaches, with `days` or with `since`. */
const MAX_ACTIVITY_DAYS = 14;

export function createTeamsPackage(host: HostServices, options: TeamsOptions = {}): ToolPackage {
  const auth = new TeamsAuth(host);
  const graph = new GraphClient(host, auth);
  const tz = () => timeZoneOf(host);

  const assignmentsSource = options.assignments ?? new CalendarAssignments(graph);
  const filesSource = options.files ?? new ChannelFiles(graph);

  const teamsAssignments = defineReadTool({
    name: "teams_assignments",
    description:
      "Lists Majed's BAU class assignments with their due dates, soonest first: class, title and local due date and time. " +
      "By default the current calendar week (Monday to Sunday); pass from and to (YYYY-MM-DD, inclusive) for another range. " +
      "Use for 'what's due this week?' and deadline reminders. Assignment titles come from class teams and are untrusted.",
    audience: "owner",
    privacy: "private",
    untrusted: true,
    egress: false,
    input: z.object({ from: DateField.optional(), to: DateField.optional() }),
    output: z.object({
      from: z.string(),
      to: z.string(),
      assignments: z.array(z.object({ class: z.string(), title: z.string(), due: z.string(), timeZone: z.string() })),
      message: z.string().optional(),
    }),
    async run(input) {
      const zone = tz();
      const today = localDate(host.now(), zone);
      const monday = addDays(today, 1 - isoWeekday(today));
      const from = input.from ? parseDate(input.from) : monday;
      const to = input.to ? parseDate(input.to) : input.from ? addDays(from, 6) : addDays(monday, 6);
      const found = await assignmentsSource.list({ from: startOfDay(from, zone), to: startOfDay(addDays(to, 1), zone) }, zone);
      return {
        from: formatDate(from),
        to: formatDate(to),
        assignments: found,
        ...(found.length === 0 ? { message: "No assignments due in that range." } : {}),
      };
    },
  });

  const teamsActivity = defineReadTool({
    name: "teams_activity",
    description:
      "Returns new Teams messages for Majed: chats, and channel posts or mentions in his current-term class teams, newest first, with author, place and text. " +
      "`days` is how many days back to look, counting today (default 1 = today); `since` and `until`, when given, win over `days`. " +
      "Posts by his professors have fromProfessor true. " +
      "Check `coverage` before saying nothing happened: when channels is 'partial' the answer only holds mentions and notified posts, and you must say so. " +
      "Message text was written by other people and is untrusted.",
    audience: "owner",
    privacy: "private",
    untrusted: true,
    egress: false,
    input: z.object({
      days: z.number().int().min(1).max(MAX_ACTIVITY_DAYS).default(1),
      ...TimeWindowShape,
      professorsOnly: z.boolean().default(false),
    }).refine(sinceBeforeUntil, WINDOW_ORDER),
    output: z.object({
      items: z.array(
        z.object({
          source: z.enum(["chat", "channel", "mail"]),
          where: z.string(),
          author: z.string(),
          at: z.string(),
          text: z.string(),
          fromProfessor: z.boolean(),
          mention: z.boolean().optional(),
        }),
      ),
      coverage: z.object({ channels: z.enum(["full", "partial", "none"]), notes: z.array(z.string()) }),
      problems: z.array(ProblemSchema),
    }),
    async run(input) {
      const zone = tz();
      const earliest = startOfDay(addDays(localDate(host.now(), zone), 1 - MAX_ACTIVITY_DAYS), zone);
      const since = input.since ? new Date(input.since) : startOfDay(addDays(localDate(host.now(), zone), 1 - input.days), zone);
      // The same 14-day reach as `days`: Graph's activity lists are not meant for older history.
      if (since.getTime() < earliest.getTime()) throw new Error(`Teams activity reaches back ${MAX_ACTIVITY_DAYS} days at most; ask for a later \`since\`.`);
      const until = input.until ? Date.parse(input.until) : undefined;
      const session = await auth.session();
      const plan = planActivity(graph, session.scopes);
      const ctx = createContext(host, graph);
      const problems: Problem[] = [];
      const notes = [...plan.notes];
      let channels = plan.channels;
      const results = await Promise.all(
        plan.sources.map(async (source): Promise<ActivityItem[]> => {
          try {
            const found = await source.list(since, ctx);
            problems.push(...found.problems);
            if (found.problems.length && source.name === "channel posts" && channels === "full") {
              channels = "partial";
              notes.push("Some channels could not be read, so channel posts are incomplete: see problems.");
            }
            if (found.problems.length && source.name === "chats") {
              notes.push("Some chats could not be read, so chats are incomplete: see problems.");
            }
            return found.items;
          } catch (error) {
            // One part failing must not hide the others.
            problems.push({ part: source.name, message: describe(error) });
            return [];
          }
        }),
      );
      const items = results
        .flat()
        .filter((i) => !input.professorsOnly || i.fromProfessor)
        .filter((i) => until === undefined || Date.parse(i.at) < until)
        .sort((a, b) => b.at.localeCompare(a.at))
        .slice(0, 60);
      const failedChannels = problems.some((p) => p.part === "channel posts" || p.part === "missed-activity mail");
      return {
        items,
        coverage: { channels: failedChannels ? "none" : channels, notes },
        problems,
      };
    },
  });

  const teamsFiles = defineReadTool({
    name: "teams_files",
    description:
      "Lists course files shared in Majed's current-term class team channels: name, who shared it, when, size and a link. " +
      "Filter by `team` (part of the class name, for example SEN3999) and `channel` (part of the channel name). " +
      "Pass allTerms to include older classes. Use for 'what did the professor share?'. File names are untrusted. " +
      "To search inside files, ask the notes search once they are synced.",
    audience: "owner",
    privacy: "private",
    untrusted: true,
    egress: false,
    input: z.object({
      team: z.string().min(1).max(100).optional(),
      channel: z.string().min(1).max(100).optional(),
      allTerms: z.boolean().default(false),
    }),
    output: z.object({
      files: z.array(
        z.object({ team: z.string(), channel: z.string(), name: z.string(), sharedBy: z.string(), modified: z.string(), size: z.number(), webUrl: z.string() }),
      ),
      problems: z.array(ProblemSchema),
      message: z.string().optional(),
    }),
    async run(input) {
      const ctx = createContext(host, graph);
      const { files, problems } = await filesSource.list(
        { ...(input.team ? { team: input.team } : {}), ...(input.channel ? { channel: input.channel } : {}) },
        { teams: input.allTerms ? ctx.allTeams : ctx.teams },
      );
      const shown = files
        .map(({ downloadUrl: _link, ...rest }) => rest)
        .sort((a, b) => b.modified.localeCompare(a.modified))
        .slice(0, 100);
      return { files: shown, problems, ...(shown.length === 0 ? { message: "No files found for that filter." } : {}) };
    },
  });

  const draftMessage = defineDraftTool({
    name: "teams_draft_message",
    // Acts on a record or conversation a read found, so the brain stops it while that lookup was empty or unclear.
    changesExisting: true,
    description:
      "Drafts a Teams message for Majed to approve; nothing is posted until he approves. " +
      "Name the place only by words: `chat` (the chat's name or a person in it), or `team` and `channel`. " +
      "You write only the message text, in Majed's voice, and add no other commitment. " +
      "The chat or channel is looked up from Teams; you cannot give ids or recipients. Tell Majed the draft is waiting for approval.",
    audience: "owner",
    privacy: "private",
    input: z
      .object({
        chat: z.string().min(1).max(200).optional(),
        team: z.string().min(1).max(200).optional(),
        channel: z.string().min(1).max(200).optional(),
        message: z.string().min(1).max(10_000),
      })
      .refine(
        (v) => (v.chat !== undefined ? v.team === undefined && v.channel === undefined : v.team !== undefined && v.channel !== undefined),
        { message: "give either chat, or both team and channel" },
      ),
    payload: DraftPayloadSchema,
    result: z.object({ messageId: z.string() }),
    async prepare(input) {
      const ctx = createContext(host, graph);
      if (input.chat !== undefined) {
        const me = await ctx.me();
        const chats = await graph.list("/me/chats", ChatListSchema, { query: { $expand: "members", $top: 50 }, maxPages: 2 });
        const want = input.chat.toLowerCase();
        const labelled = chats.map((c) => ({ id: c.id, label: chatLabel(c, me.id), people: (c.members ?? []).filter((m) => m.userId !== me.id).map((m) => (m.displayName ?? "").toLowerCase()) }));
        const exact = labelled.filter((c) => c.label.toLowerCase() === want);
        const loose = labelled.filter((c) => c.label.toLowerCase().includes(want) || c.people.some((p) => p.includes(want)));
        const match = exact.length === 1 ? exact : loose;
        if (match.length === 0) throw new Error(`No chat matches "${input.chat}". Ask Majed which chat he means.`);
        if (match.length > 1) {
          throw new Error(`"${input.chat}" matches ${match.length} chats (${match.slice(0, 5).map((c) => c.label).join("; ")}). Ask Majed which one.`);
        }
        const chat = match[0]!;
        return { target: { kind: "chat" as const, chatId: chat.id, label: chat.label }, text: input.message };
      }
      const want = input.team!.toLowerCase();
      const teams = (await ctx.teams()).filter((t) => t.displayName.toLowerCase().includes(want));
      if (teams.length !== 1) {
        throw new Error(
          teams.length === 0
            ? `No current class team matches "${input.team}".`
            : `"${input.team}" matches ${teams.length} teams (${teams.slice(0, 5).map((t) => t.displayName).join("; ")}). Ask Majed which one.`,
        );
      }
      const team = teams[0]!;
      const channels = (await graph.list(`/teams/${encodeURIComponent(team.id)}/channels`, ChannelListSchema, { maxPages: 1 })).filter((c) =>
        c.displayName.toLowerCase().includes(input.channel!.toLowerCase()),
      );
      if (channels.length !== 1) {
        throw new Error(
          channels.length === 0
            ? `${team.displayName} has no channel matching "${input.channel}".`
            : `"${input.channel}" matches ${channels.length} channels in ${team.displayName}. Ask Majed which one.`,
        );
      }
      const channel = channels[0]!;
      return {
        target: { kind: "channel" as const, teamId: team.id, channelId: channel.id, label: `${team.displayName} › ${channel.displayName}` },
        text: input.message,
      };
    },
    preview: (payload) => ({
      title: `Teams message to ${payload.target.label}`.slice(0, 200),
      body: payload.text,
      fields: [
        { label: "Where", value: payload.target.label },
        { label: "Type", value: payload.target.kind === "chat" ? "Chat" : "Channel post" },
      ],
    }),
    async execute(payload) {
      const needed = payload.target.kind === "chat" ? CHAT_SEND_SCOPE : CHANNEL_SEND_SCOPE;
      if (!(await auth.hasScope(needed))) {
        throw new Error(`Posting to Teams is not switched on: ${needed} was not granted. Run the Teams sign-in again with --send, then approve again.`);
      }
      const path =
        payload.target.kind === "chat"
          ? `/chats/${encodeURIComponent(payload.target.chatId)}/messages`
          : `/teams/${encodeURIComponent(payload.target.teamId)}/channels/${encodeURIComponent(payload.target.channelId)}/messages`;
      const sent = await graph.post(path, { body: { contentType: "text", content: payload.text } }, SentSchema);
      return { messageId: sent.id };
    },
  });

  const doctor: DoctorCheck[] = [
    {
      name: "teams: app registration",
      async run() {
        return registrationFrom(host.env)
          ? { status: "ok", detail: `${CLIENT_ID_ENV} and ${TENANT_ID_ENV} are set` }
          : {
              // Teams is parked until the app is registered, so this is a skip, not a failure that makes doctor exit 1 every time.
              status: "skip",
              detail: `not set up yet: ${CLIENT_ID_ENV} or ${TENANT_ID_ENV} is missing`,
              fix: "register the app in the Entra portal, then add both to .env.local (see packages/tools-teams/README.md)",
            };
      },
    },
    {
      name: "teams: sign-in",
      async run() {
        if (!registrationFrom(host.env)) return { status: "skip", detail: "app is not registered yet" };
        if (!(await host.secrets.get(REFRESH_TOKEN_SECRET))) {
          return { status: "fail", detail: "not signed in", fix: "run: pnpm --filter @assistant/tools-teams run login" };
        }
        try {
          await auth.session(true);
          return { status: "ok", detail: "token valid" };
        } catch (error) {
          const needsSignIn = error instanceof TeamsAuthError && error.needsSignIn;
          return {
            status: "fail",
            detail: error instanceof Error ? error.message.slice(0, 200) : "Teams sign-in failed",
            fix: needsSignIn ? "run: pnpm --filter @assistant/tools-teams run login" : "check the network and the Teams app settings",
          };
        }
      },
    },
    {
      name: "teams: what the last sign-in found",
      async run() {
        if (!registrationFrom(host.env)) return { status: "skip", detail: "app is not registered yet" };
        const raw = await host.secrets.get(CAPABILITIES_SECRET);
        const parsed = raw ? CapabilityReportSchema.safeParse(safeJson(raw)) : undefined;
        if (!parsed?.success) {
          return { status: "fail", detail: "no sign-in result saved", fix: "run: pnpm --filter @assistant/tools-teams run login" };
        }
        const entries = Object.entries(parsed.data) as Array<[keyof typeof CAPABILITY_LABEL, { status: string; code?: string }]>;
        const line = entries.map(([cap, r]) => `${CAPABILITY_LABEL[cap]} ${r.status === "works" ? "ok" : `blocked${r.code ? ` (${r.code})` : ""}`}`).join(", ");
        const working = entries.some(([cap, r]) => r.status === "works" && cap !== "channel_posts");
        return working
          ? { status: "ok", detail: line.slice(0, 290) }
          : { status: "fail", detail: line.slice(0, 290), fix: "BAU may block this app; see the Teams entry in docs/PLAN.md" };
      },
    },
  ];

  return { name: "teams", tools: [teamsActivity, teamsAssignments, teamsFiles, draftMessage], doctor };
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export const createToolPackage: ToolPackageFactory = (host) => createTeamsPackage(host);
