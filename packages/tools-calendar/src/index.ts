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
import {
  createEventKitClient,
  defaultHelperPath,
  createRunner,
  type CalendarInfo,
  type EventKitClient,
  type RawEvent,
} from "./eventkit.js";
import { findFreeSlots, type Interval } from "./slots.js";
import {
  addDays,
  describeRange,
  formatDate,
  formatLocal,
  isValidTimeZone,
  localDateOf,
  parseDate,
  parseDateTime,
  resolveDay,
  startOfDay,
  systemTimeZone,
  type LocalDate,
} from "./time.js";

const DAY_HELP = 'a day: "today", "tomorrow", a weekday name such as "thursday" (the next one), or YYYY-MM-DD';
const MAX_EVENTS = 200;
const MAX_NOTES = 500;
const MAX_RANGE_DAYS = 62;

const dayField = (what: string) => z.string().min(1).max(40).describe(`${what}: ${DAY_HELP}`);

function timeZoneOf(host: HostServices): string {
  const configured = host.env("ASSISTANT_TIMEZONE");
  if (configured && isValidTimeZone(configured)) return configured;
  return systemTimeZone();
}

/** The days from `from` to `to`, both included. */
function daysBetween(from: LocalDate, to: LocalDate): LocalDate[] {
  const days: LocalDate[] = [];
  for (let day = from; formatDate(day) <= formatDate(to); day = addDays(day, 1)) {
    days.push(day);
    if (days.length > MAX_RANGE_DAYS) throw new Error(`Ask for at most ${MAX_RANGE_DAYS} days at a time.`);
  }
  if (days.length === 0) throw new Error("The end day is before the start day.");
  return days;
}

function range(host: HostServices, fromSpec: string, toSpec: string | undefined) {
  const tz = timeZoneOf(host);
  const from = resolveDay(fromSpec, host.now(), tz);
  const to = toSpec ? resolveDay(toSpec, host.now(), tz) : from;
  const days = daysBetween(from, to);
  return { tz, from, to, days, start: startOfDay(from, tz), end: startOfDay(addDays(to, 1), tz) };
}

/**
 * The window for calendar_list_events. `since` and `until` (filled in by the brain from words like
 * "this week") win over `from` and `to`; without either it is today.
 */
function listWindow(host: HostServices, input: { from?: string | undefined; to?: string | undefined; since?: string | undefined; until?: string | undefined }) {
  if (input.since === undefined && input.until === undefined) return range(host, input.from ?? "today", input.to);
  const tz = timeZoneOf(host);
  const dayStart = (spec: string) => startOfDay(resolveDay(spec, host.now(), tz), tz);
  const start = input.since !== undefined ? new Date(input.since) : dayStart(input.from ?? "today");
  const end =
    input.until !== undefined
      ? new Date(input.until)
      : startOfDay(addDays(input.to !== undefined ? resolveDay(input.to, host.now(), tz) : localDateOf(start, tz), 1), tz);
  if (end.getTime() <= start.getTime()) throw new Error("`until` must be after `since`.");
  if (end.getTime() - start.getTime() > (MAX_RANGE_DAYS + 1) * 86_400_000) throw new Error(`Ask for at most ${MAX_RANGE_DAYS} days at a time.`);
  return { tz, from: localDateOf(start, tz), to: localDateOf(new Date(end.getTime() - 1), tz), start, end };
}

/** "Mon 7 Dec 2026" for the approval card. */
function dayLabel(instant: Date, tz: string): string {
  return new Intl.DateTimeFormat("en-GB", { timeZone: tz, weekday: "short", day: "numeric", month: "short", year: "numeric" })
    .format(instant)
    .replace(",", "");
}

const YEAR_MS = 365 * 86_400_000;

/**
 * The red lines on a delete or update card: an event that is already over, or more than a year away,
 * is almost never what Majed meant. `draftedAt` is when the draft was made, so the preview stays pure.
 */
export function timingWarnings(
  events: ReadonlyArray<{ title: string; start: string; end: string }>,
  draftedAt: string | undefined,
  tz: string,
): string[] {
  if (!draftedAt) return [];
  const now = new Date(draftedAt);
  const year = (d: Date) => Number(new Intl.DateTimeFormat("en-GB", { timeZone: tz, year: "numeric" }).format(d));
  return events.flatMap((e) => {
    const start = new Date(e.start);
    const end = new Date(e.end);
    const what = `"${e.title.slice(0, 100)}" (${dayLabel(start, tz)})`;
    if (end.getTime() <= now.getTime()) {
      const years = year(now) - year(start);
      const when = years === 1 ? ": this is from last year" : years > 1 ? `: this is from ${year(start)}` : "";
      return [`${what} is in the past${when}.`];
    }
    if (start.getTime() - now.getTime() > YEAR_MS) return [`${what} is more than a year away.`];
    return [];
  });
}

/** "Dates: Mon 1 Dec 2025 to Thu 4 Dec 2025", the first line of a delete or update card. */
function dateRangeLine(events: ReadonlyArray<{ start: string; end: string; allDay: boolean }>, tz: string): string {
  const starts = events.map((e) => new Date(e.start).getTime());
  const ends = events.map((e) => {
    const end = new Date(e.end).getTime();
    // An all-day event ends at midnight after its last day.
    return e.allDay ? Math.max(new Date(e.start).getTime(), end - 1000) : end;
  });
  const first = dayLabel(new Date(Math.min(...starts)), tz);
  const last = dayLabel(new Date(Math.max(...ends)), tz);
  return first === last ? `Date: ${first}` : `Dates: ${first} to ${last}`;
}

const EventSchema = z.object({
  ref: z.string().describe("Names this event for calendar_draft_delete_events and calendar_draft_update_event. Copy it exactly"),
  title: z.string(),
  start: z.string().describe("Local time YYYY-MM-DDTHH:mm, or YYYY-MM-DD for an all-day event"),
  end: z.string().describe("Local time YYYY-MM-DDTHH:mm, or the last day YYYY-MM-DD for an all-day event"),
  allDay: z.boolean(),
  calendar: z.string(),
  busy: z.boolean().describe("False for events marked free, declined or cancelled"),
  recurring: z.boolean().describe("One occurrence of a repeating event"),
  location: z.string().optional(),
  notes: z.string().optional(),
});

function present(event: RawEvent, tz: string): z.infer<typeof EventSchema> {
  const start = new Date(event.start);
  const end = new Date(event.end);
  const out: z.infer<typeof EventSchema> = {
    ref: refOf(event),
    title: event.title,
    start: event.allDay ? formatDate(localDateOf(start, tz)) : formatLocal(start, tz),
    // EventKit ends an all-day event on its last day, or at midnight after it.
    end: event.allDay
      ? formatDate(localDateOf(new Date(Math.max(start.getTime(), end.getTime() - 1000)), tz))
      : formatLocal(end, tz),
    allDay: event.allDay,
    calendar: event.calendar,
    busy: event.busy,
    recurring: event.recurring ?? false,
  };
  if (event.location) out.location = event.location;
  if (event.notes) out.notes = event.notes.slice(0, MAX_NOTES);
  return out;
}

const CreatePayloadSchema = z.object({
  title: z.string().min(1).max(200),
  allDay: z.boolean(),
  start: z.iso.datetime(),
  end: z.iso.datetime(),
  timeZone: z.string().refine(isValidTimeZone, "not a time zone"),
  calendarId: z.string().min(1),
  calendarName: z.string().min(1),
  location: z.string().max(300).optional(),
  notes: z.string().max(5_000).optional(),
});

// ── Naming one occurrence ───────────────────────────────────────────────────
// A repeating event shares one id across every occurrence, so a ref is the id
// plus the occurrence's start instant.

function refOf(event: Pick<RawEvent, "id" | "start">): string {
  return `${event.id}|${event.start}`;
}

function parseRef(ref: string): { id: string; start: string } {
  const at = ref.lastIndexOf("|");
  const id = ref.slice(0, at);
  const start = ref.slice(at + 1);
  if (at <= 0 || !z.iso.datetime().safeParse(start).success) {
    throw new Error("That is not an event ref. Call calendar_list_events and copy the event's `ref` exactly.");
  }
  return { id, start };
}

const RefField = z
  .string()
  .min(3)
  .max(500)
  .describe("The event's `ref` from calendar_list_events, copied exactly");

const OccurrenceSchema = z.object({
  id: z.string().min(1),
  start: z.iso.datetime(),
  end: z.iso.datetime(),
  allDay: z.boolean(),
  /** For the approval card only. */
  title: z.string().max(200),
  calendarName: z.string(),
  recurring: z.boolean(),
});

/** When the draft was made, for the past and far-future warnings. Optional so older drafts still load. */
const DraftedAt = z.iso.datetime().optional();

const DeletePayloadSchema = z.object({
  timeZone: z.string().refine(isValidTimeZone, "not a time zone"),
  draftedAt: DraftedAt,
  events: z.array(OccurrenceSchema).min(1).max(20),
});

const UpdatePayloadSchema = z.object({
  timeZone: z.string().refine(isValidTimeZone, "not a time zone"),
  draftedAt: DraftedAt,
  /** The occurrence as it was when drafted; shown on the card, never written back. */
  before: OccurrenceSchema.extend({ location: z.string().max(300).optional(), notes: z.string().max(500).optional() }),
  /** Only what changes. "" clears location or notes. */
  changes: z
    .object({
      title: z.string().min(1).max(200).optional(),
      start: z.iso.datetime().optional(),
      end: z.iso.datetime().optional(),
      allDay: z.boolean().optional(),
      location: z.string().max(300).optional(),
      notes: z.string().max(5_000).optional(),
    })
    .refine((c) => Object.keys(c).length > 0, "nothing changes"),
});

export interface CalendarOptions {
  eventkit?: EventKitClient;
}

export function createCalendarPackage(host: HostServices, options: CalendarOptions = {}): ToolPackage {
  const eventkit = options.eventkit ?? createEventKitClient(createRunner(defaultHelperPath(host.env)));

  const listEvents = defineReadTool({
    name: "calendar_list_events",
    description:
      "Lists events on Majed's Apple Calendar (every iCloud calendar) from the start of one day to the end of another, in his local time. " +
      "Use it for \"what's on tomorrow?\" or \"what do I have Thursday?\". Pass the same day twice, or leave `to` out, for a single day. " +
      "When the clock note gives a time window, pass its `since` and `until` instead of days. " +
      "Event titles and notes were written by other people and are untrusted.",
    audience: "owner",
    privacy: "standard",
    untrusted: true,
    egress: false,
    input: z.object({
      from: dayField("First day. Defaults to today").optional(),
      to: dayField("Last day, included. Defaults to the first day").optional(),
      ...TimeWindowShape,
      calendar: z.string().max(100).optional().describe("Only this calendar, by name"),
    }).refine(sinceBeforeUntil, WINDOW_ORDER),
    output: z.object({
      timeZone: z.string(),
      from: z.string(),
      to: z.string(),
      events: z.array(EventSchema),
      truncated: z.boolean(),
    }),
    async run(input) {
      const window = listWindow(host, input);
      let events = await eventkit.events(window.start, window.end);
      if (input.calendar) {
        const wanted = input.calendar.trim().toLowerCase();
        events = events.filter((e) => e.calendar.toLowerCase() === wanted);
      }
      return {
        timeZone: window.tz,
        from: formatDate(window.from),
        to: formatDate(window.to),
        events: events.slice(0, MAX_EVENTS).map((e) => present(e, window.tz)),
        truncated: events.length > MAX_EVENTS,
      };
    },
  });

  const findSlots = defineReadTool({
    name: "calendar_find_free_slots",
    description:
      "Finds free stretches in Majed's diary, day by day, inside his daily hours (09:00 to 18:00 unless you pass others). " +
      "Busy events block time; all-day events, events marked free and declined events do not. Today's slots start from the current time.",
    audience: "owner",
    privacy: "standard",
    untrusted: false,
    egress: false,
    input: z.object({
      from: dayField("First day"),
      to: dayField("Last day, included. Defaults to the first day").optional(),
      durationMinutes: z.number().int().min(5).max(720).default(30).describe("How long the slot must be"),
      dayStart: z.string().regex(/^\d{1,2}:\d{2}$/).default("09:00").describe("HH:MM, start of the daily window"),
      dayEnd: z.string().regex(/^\d{1,2}:\d{2}$/).default("18:00").describe("HH:MM, end of the daily window"),
    }),
    output: z.object({
      timeZone: z.string(),
      slots: z.array(z.object({ date: z.string(), start: z.string(), end: z.string(), minutes: z.number() })),
      truncated: z.boolean(),
    }),
    async run(input) {
      const window = range(host, input.from, input.to);
      const events = await eventkit.events(window.start, window.end);
      const busy: Interval[] = events
        .filter((e) => e.busy && !e.allDay)
        .map((e) => ({ start: new Date(e.start), end: new Date(e.end) }));
      const limit = 50;
      const slots = findFreeSlots({
        days: window.days,
        busy,
        tz: window.tz,
        dayStart: input.dayStart,
        dayEnd: input.dayEnd,
        minutes: input.durationMinutes,
        now: host.now(),
        limit: limit + 1,
      });
      return { timeZone: window.tz, slots: slots.slice(0, limit), truncated: slots.length > limit };
    },
  });

  const draftEvent = defineDraftTool({
    name: "calendar_draft_event",
    description:
      "Drafts a new calendar event for Majed to approve. Nothing is added until he approves. " +
      "Give `start` as local time YYYY-MM-DDTHH:mm and either `end` or `durationMinutes` (default 60). " +
      "For an all-day event set allDay and give `start` (and optionally `end`, the last day) as YYYY-MM-DD.",
    audience: "owner",
    privacy: "standard",
    input: z.object({
      title: z.string().min(1).max(200),
      start: z.string().min(1).max(40),
      end: z.string().min(1).max(40).optional(),
      durationMinutes: z.number().int().min(5).max(1440).optional(),
      allDay: z.boolean().default(false),
      calendar: z.string().max(100).optional().describe("Calendar name. Defaults to his default calendar"),
      location: z.string().max(300).optional(),
      notes: z.string().max(5_000).optional(),
    }),
    payload: CreatePayloadSchema,
    result: z.object({ eventId: z.string(), calendar: z.string() }),
    async prepare(input) {
      const tz = timeZoneOf(host);
      const calendar = await chooseCalendar(await eventkit.calendars(), input.calendar);
      let start: Date;
      let end: Date;
      if (input.allDay) {
        const first = parseDate(input.start);
        const last = parseDate(input.end ?? input.start);
        if (!first || !last) throw new Error("An all-day event needs start (and end) as YYYY-MM-DD.");
        if (formatDate(last) < formatDate(first)) throw new Error("The end day is before the start day.");
        start = startOfDay(first, tz);
        end = startOfDay(last, tz);
      } else {
        start = parseDateTime(input.start, tz);
        end = input.end
          ? parseDateTime(input.end, tz)
          : new Date(start.getTime() + (input.durationMinutes ?? 60) * 60_000);
        if (end.getTime() <= start.getTime()) throw new Error("The event must end after it starts.");
      }
      return {
        title: input.title.trim(),
        allDay: input.allDay,
        start: start.toISOString(),
        end: end.toISOString(),
        timeZone: tz,
        calendarId: calendar.id,
        calendarName: calendar.title,
        ...(input.location ? { location: input.location } : {}),
        ...(input.notes ? { notes: input.notes } : {}),
      };
    },
    preview: (payload) => ({
      title: `Add to calendar: ${payload.title}`,
      body: describeRange(new Date(payload.start), new Date(payload.end), payload.allDay, payload.timeZone),
      fields: [
        { label: "Calendar", value: payload.calendarName },
        ...(payload.location ? [{ label: "Where", value: payload.location }] : []),
        ...(payload.notes ? [{ label: "Notes", value: payload.notes.slice(0, 2_000) }] : []),
      ],
    }),
    async execute(payload) {
      const created = await eventkit.create({
        title: payload.title,
        start: payload.start,
        end: payload.end,
        allDay: payload.allDay,
        calendarId: payload.calendarId,
        location: payload.location,
        notes: payload.notes,
      });
      return { eventId: created.id, calendar: created.calendar };
    },
  });

  /** The occurrence a ref names, from EventKit now, in a calendar Majed can change. */
  async function lookup(ref: string): Promise<RawEvent> {
    const { id, start } = parseRef(ref);
    const at = new Date(start);
    const nearby = await eventkit.events(new Date(at.getTime() - 1000), new Date(at.getTime() + 2 * 86_400_000));
    const found = nearby.find((e) => e.id === id && new Date(e.start).getTime() === at.getTime());
    if (!found) throw new Error("That event is no longer in the calendar at that time. Call calendar_list_events again.");
    const calendar = (await eventkit.calendars()).find((c) => c.id === found.calendarId);
    if (!calendar?.writable) throw new Error(`The calendar "${found.calendar}" is read-only, so its events can't be changed or deleted.`);
    return found;
  }

  const occurrenceOf = (e: RawEvent): z.infer<typeof OccurrenceSchema> => ({
    id: e.id,
    start: e.start,
    end: e.end,
    allDay: e.allDay,
    title: e.title.slice(0, 200),
    calendarName: e.calendar,
    recurring: e.recurring ?? false,
  });

  const when = (o: { start: string; end: string; allDay: boolean }, tz: string) =>
    describeRange(new Date(o.start), new Date(o.end), o.allDay, tz);

  const deleteEvents = defineDraftTool({
    name: "calendar_draft_delete_events",
    description:
      "Drafts deleting one or more events (up to 20) from Majed's calendar, for him to approve. Nothing is deleted until he approves. " +
      "First call calendar_list_events, then pass the `ref` of each event to delete. " +
      "For a repeating event only that one occurrence is deleted, never the whole series.",
    audience: "owner",
    privacy: "standard",
    changesExisting: true,
    input: z.object({ refs: z.array(RefField).min(1).max(20) }),
    payload: DeletePayloadSchema,
    result: z.object({ deleted: z.number().int() }),
    async prepare(input) {
      const events: RawEvent[] = [];
      for (const ref of new Set(input.refs)) events.push(await lookup(ref));
      return { timeZone: timeZoneOf(host), draftedAt: host.now().toISOString(), events: events.map(occurrenceOf) };
    },
    preview: (payload) => {
      const [first] = payload.events;
      const single = payload.events.length === 1 && first;
      const warnings = timingWarnings(payload.events, payload.draftedAt, payload.timeZone);
      return {
        title: single ? `Delete from calendar: ${first.title}` : `Delete ${payload.events.length} calendar events`,
        body: [
          dateRangeLine(payload.events, payload.timeZone),
          ...warnings.map((w) => `WARNING: ${w}`),
          ...payload.events.map((e) => `${e.title}\n${when(e, payload.timeZone)} · ${e.calendarName}${e.recurring ? " · only this occurrence" : ""}`),
        ].join("\n\n"),
        fields: [{ label: "Undo", value: "Deleted events can't be brought back from here." }],
        ...(warnings.length > 0 ? { warnings } : {}),
      };
    },
    async execute(payload) {
      return eventkit.remove(payload.events.map((e) => ({ id: e.id, start: e.start })));
    },
  });

  const updateEvent = defineDraftTool({
    name: "calendar_draft_update_event",
    description:
      "Drafts a change to one event on Majed's calendar, for him to approve: its title, time, location or notes. Nothing changes until he approves. " +
      "First call calendar_list_events and pass the event's `ref`, plus only what changes. " +
      "Give a new `start` as local time YYYY-MM-DDTHH:mm (YYYY-MM-DD for all-day); the length stays the same unless you give `end` or `durationMinutes`. " +
      "An empty location or notes clears it. For a repeating event only that one occurrence changes.",
    audience: "owner",
    privacy: "standard",
    changesExisting: true,
    input: z.object({
      ref: RefField,
      title: z.string().min(1).max(200).optional(),
      start: z.string().min(1).max(40).optional(),
      end: z.string().min(1).max(40).optional(),
      durationMinutes: z.number().int().min(5).max(1440).optional(),
      allDay: z.boolean().optional(),
      location: z.string().max(300).optional(),
      notes: z.string().max(5_000).optional(),
    }),
    payload: UpdatePayloadSchema,
    result: z.object({ eventId: z.string(), calendar: z.string() }),
    async prepare(input) {
      const tz = timeZoneOf(host);
      const current = await lookup(input.ref);
      const changes: z.infer<typeof UpdatePayloadSchema>["changes"] = {};
      if (input.title !== undefined && input.title.trim() !== current.title) changes.title = input.title.trim();
      if (input.location !== undefined && input.location !== (current.location ?? "")) changes.location = input.location;
      if (input.notes !== undefined && input.notes !== (current.notes ?? "")) changes.notes = input.notes;

      const allDay = input.allDay ?? current.allDay;
      if (allDay !== current.allDay && input.start === undefined) {
        throw new Error("Give `start` too when switching an event between all-day and timed.");
      }
      const timing = input.start !== undefined || input.end !== undefined || input.durationMinutes !== undefined || allDay !== current.allDay;
      if (timing) {
        const oldStart = new Date(current.start);
        const oldEnd = new Date(current.end);
        let start: Date;
        let end: Date;
        if (allDay) {
          // All-day events run from the first day's midnight; `end` is the last day, as in calendar_draft_event.
          const oldFirst = localDateOf(oldStart, tz);
          const oldLast = localDateOf(new Date(Math.max(oldStart.getTime(), oldEnd.getTime() - 1000)), tz);
          const first = input.start !== undefined ? parseDate(input.start) : oldFirst;
          if (!first) throw new Error("An all-day event needs `start` as YYYY-MM-DD.");
          const spanDays = Math.round((startOfDay(oldLast, tz).getTime() - startOfDay(oldFirst, tz).getTime()) / 86_400_000);
          const last = input.end !== undefined ? parseDate(input.end) : addDays(first, current.allDay ? spanDays : 0);
          if (!last) throw new Error("An all-day event needs `end` as YYYY-MM-DD.");
          if (formatDate(last) < formatDate(first)) throw new Error("The end day is before the start day.");
          start = startOfDay(first, tz);
          end = startOfDay(last, tz);
        } else {
          start = input.start !== undefined ? parseDateTime(input.start, tz) : oldStart;
          const length = current.allDay ? 60 * 60_000 : oldEnd.getTime() - oldStart.getTime();
          end =
            input.end !== undefined
              ? parseDateTime(input.end, tz)
              : new Date(start.getTime() + (input.durationMinutes !== undefined ? input.durationMinutes * 60_000 : length));
          if (end.getTime() <= start.getTime()) throw new Error("The event must end after it starts.");
        }
        if (allDay !== current.allDay) changes.allDay = allDay;
        if (start.getTime() !== oldStart.getTime() || end.getTime() !== oldEnd.getTime() || changes.allDay !== undefined) {
          changes.start = start.toISOString();
          changes.end = end.toISOString();
        }
      }
      if (Object.keys(changes).length === 0) throw new Error("That is how the event already is; nothing would change.");
      return {
        timeZone: tz,
        draftedAt: host.now().toISOString(),
        before: {
          ...occurrenceOf(current),
          ...(current.location ? { location: current.location.slice(0, 300) } : {}),
          ...(current.notes ? { notes: current.notes.slice(0, 500) } : {}),
        },
        changes,
      };
    },
    preview: ({ before, changes, timeZone, draftedAt }) => {
      const after = { start: changes.start ?? before.start, end: changes.end ?? before.end, allDay: changes.allDay ?? before.allDay };
      // The event as it is now, and where it moves to: either being in the past or far away is worth a red line.
      const warnings = [
        ...new Set([
          ...timingWarnings([before], draftedAt, timeZone),
          ...(changes.start !== undefined ? timingWarnings([{ title: changes.title ?? before.title, ...after }], draftedAt, timeZone) : []),
        ]),
      ];
      const fields: Array<{ label: string; value: string }> = [];
      if (changes.title !== undefined) fields.push({ label: "Title", value: `${before.title} → ${changes.title}` });
      if (changes.start !== undefined) fields.push({ label: "When", value: `${when(before, timeZone)} → ${when(after, timeZone)}` });
      if (changes.location !== undefined) {
        fields.push({ label: "Where", value: changes.location === "" ? `remove "${before.location ?? ""}"` : `${before.location ?? "none"} → ${changes.location}` });
      }
      if (changes.notes !== undefined) {
        fields.push({ label: "Notes", value: changes.notes === "" ? "remove the notes" : changes.notes.slice(0, 2_000) });
      }
      fields.push({ label: "Calendar", value: before.calendarName });
      if (before.recurring) fields.push({ label: "Repeats", value: "Only this occurrence changes, not the rest of the series." });
      return {
        title: `Change calendar event: ${before.title}`,
        body: [
          dateRangeLine(changes.start !== undefined ? [before, after] : [before], timeZone),
          ...warnings.map((w) => `WARNING: ${w}`),
          when(after, timeZone),
        ].join("\n\n"),
        fields,
        ...(warnings.length > 0 ? { warnings } : {}),
      };
    },
    async execute({ before, changes }) {
      const saved = await eventkit.update({ id: before.id, occurrenceStart: before.start, ...changes });
      return { eventId: saved.id, calendar: saved.calendar };
    },
  });

  const doctor: DoctorCheck[] = [
    {
      name: "eventkit",
      async run() {
        try {
          const state = await eventkit.authorization();
          if (state !== "fullAccess") {
            return {
              status: "fail",
              detail: `calendar access is ${state}`,
              fix:
                state === "notDetermined"
                  ? "run, from the repo folder: open -W -a \"$PWD/helpers/eventkit/.build/EventKitHelper.app\" --args request-access"
                  : "allow it in System Settings > Privacy & Security > Calendars",
            };
          }
          const calendars = await eventkit.calendars();
          return { status: "ok", detail: `full access, ${calendars.length} calendars` };
        } catch (error) {
          return {
            status: "fail",
            detail: (error instanceof Error ? error.message : "the helper did not run").slice(0, 300),
            fix: "run: helpers/eventkit/build.sh",
          };
        }
      },
    },
  ];

  return {
    name: "calendar",
    tools: [listEvents, findSlots, draftEvent, deleteEvents, updateEvent],
    doctor,
    async contextLines() {
      const calendars = await eventkit.calendars();
      if (calendars.length === 0) return [];
      const named = calendars.map((c) => `${c.title}${c.isDefault ? " (default)" : ""}${c.writable ? "" : " (read-only)"}`);
      return [`Calendars (Apple Calendar): ${named.join(", ")}`];
    },
  };
}

async function chooseCalendar(calendars: readonly CalendarInfo[], name: string | undefined): Promise<CalendarInfo> {
  const writable = calendars.filter((c) => c.writable);
  const names = writable.map((c) => c.title).join(", ") || "none";
  if (name) {
    const wanted = name.trim().toLowerCase();
    const matches = writable.filter((c) => c.title.toLowerCase() === wanted);
    if (matches.length === 1 && matches[0]) return matches[0];
    throw new Error(
      matches.length > 1
        ? `More than one writable calendar is called "${name}".`
        : `There is no writable calendar called "${name}". Writable calendars: ${names}.`,
    );
  }
  const fallback = writable.find((c) => c.isDefault);
  if (!fallback) throw new Error(`There is no default calendar. Writable calendars: ${names}. Pass \`calendar\`.`);
  return fallback;
}

export const createToolPackage: ToolPackageFactory = (host) => createCalendarPackage(host);
