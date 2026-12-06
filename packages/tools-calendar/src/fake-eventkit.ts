import type { CalendarInfo, EventChange, EventKitClient, NewEvent, Occurrence, RawEvent } from "./eventkit.js";

export const CALENDARS: CalendarInfo[] = [
  { id: "cal-home", title: "Home", source: "iCloud", type: "caldav", writable: true, isDefault: true },
  { id: "cal-work", title: "Kagu", source: "iCloud", type: "caldav", writable: true, isDefault: false },
  { id: "cal-holidays", title: "Holidays", source: "Subscribed", type: "subscription", writable: false, isDefault: false },
];

/** An in-memory EventKit: returns the events that overlap the window, records creates, changes and deletes. */
export function fakeEventKit(events: RawEvent[] = [], authorization: "fullAccess" | "notDetermined" = "fullAccess") {
  const created: NewEvent[] = [];
  const updated: EventChange[] = [];
  const removed: Occurrence[][] = [];
  const windows: Array<{ from: string; to: string }> = [];
  const find = (id: string, start: string) => {
    const found = events.find((e) => e.id === id && new Date(e.start).getTime() === new Date(start).getTime());
    if (!found) throw new Error(`that event is no longer in the calendar at ${start}; list the events again`);
    return found;
  };
  const client: EventKitClient = {
    authorization: async () => authorization,
    calendars: async () => CALENDARS,
    events: async (from, to) => {
      windows.push({ from: from.toISOString(), to: to.toISOString() });
      return events.filter((e) => new Date(e.end) > from && new Date(e.start) < to);
    },
    create: async (event) => {
      created.push(event);
      return { id: `new-${created.length}`, calendarId: event.calendarId, calendar: "Home" };
    },
    update: async (change) => {
      const found = find(change.id, change.occurrenceStart);
      updated.push(change);
      return { id: found.id, calendarId: found.calendarId, calendar: found.calendar };
    },
    remove: async (occurrences) => {
      for (const o of occurrences) find(o.id, o.start);
      removed.push([...occurrences]);
      return { deleted: occurrences.length };
    },
  };
  return { client, created, updated, removed, windows };
}

export function event(partial: Partial<RawEvent> & Pick<RawEvent, "title" | "start" | "end">): RawEvent {
  return { id: partial.title, allDay: false, calendarId: "cal-home", calendar: "Home", busy: true, ...partial };
}
