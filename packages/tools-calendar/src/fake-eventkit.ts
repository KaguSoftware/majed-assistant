import type { CalendarInfo, EventKitClient, NewEvent, RawEvent } from "./eventkit.js";

export const CALENDARS: CalendarInfo[] = [
  { id: "cal-home", title: "Home", source: "iCloud", type: "caldav", writable: true, isDefault: true },
  { id: "cal-work", title: "Kagu", source: "iCloud", type: "caldav", writable: true, isDefault: false },
  { id: "cal-holidays", title: "Holidays", source: "Subscribed", type: "subscription", writable: false, isDefault: false },
];

/** An in-memory EventKit: returns the events that overlap the window, records creates. */
export function fakeEventKit(events: RawEvent[] = [], authorization: "fullAccess" | "notDetermined" = "fullAccess") {
  const created: NewEvent[] = [];
  const windows: Array<{ from: string; to: string }> = [];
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
  };
  return { client, created, windows };
}

export function event(partial: Partial<RawEvent> & Pick<RawEvent, "title" | "start" | "end">): RawEvent {
  return { id: partial.title, allDay: false, calendarId: "cal-home", calendar: "Home", busy: true, ...partial };
}
