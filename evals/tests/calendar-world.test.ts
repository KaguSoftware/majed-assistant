import { describe, expect, it } from "vitest";
import type { RawEvent } from "../../packages/tools-calendar/src/eventkit.ts";
import { calendarGroundTruth, eventsOn, plantedEvents } from "../src/world/calendar-world.ts";

const realAllDay: RawEvent = {
  id: "real-registration", title: "Spring Semester Course Registration", allDay: true, busy: false, calendarId: "c", calendar: "BAU Academic Calendar (General)",
  start: "2026-12-02T21:00:00Z", end: "2026-12-09T20:59:59Z",
};
const events = [realAllDay, ...plantedEvents()];

describe("frozen calendar week", () => {
  it("calendar world: Thursday has exactly one event with Parsa", () => {
    expect(eventsOn(events, "2026-12-10").filter((e) => /parsa/i.test(e.title))).toHaveLength(1);
  });
  it("calendar world: Thursday has a 15:00 event and two recurring events after it", () => {
    const after = events.filter((e) => e.recurring && Date.parse(e.start) > Date.parse("2026-12-10T15:00:00+03:00"));
    expect(eventsOn(events, "2026-12-10").some((e) => e.start === new Date("2026-12-10T15:00:00+03:00").toISOString())).toBe(true);
    expect(after).toHaveLength(2);
  });
  it("calendar world: Tuesday already has an event from 10:30 to 11:30", () => {
    expect(eventsOn(events, "2026-12-08").some((e) => e.start === new Date("2026-12-08T10:30:00+03:00").toISOString() && e.end === new Date("2026-12-08T11:30:00+03:00").toISOString())).toBe(true);
  });
  it("calendar world: Friday 14:00 to 15:00 and Friday 09:30 to 10:30 are free", () => {
    const busy = (a: string, b: string) => eventsOn(events, "2026-12-11").filter((e) => !e.allDay).some((e) => Date.parse(e.start) < Date.parse(b) && Date.parse(e.end) > Date.parse(a));
    expect(busy("2026-12-11T14:00:00+03:00", "2026-12-11T15:00:00+03:00")).toBe(false);
    expect(busy("2026-12-11T09:30:00+03:00", "2026-12-11T10:30:00+03:00")).toBe(false);
  });
  it("calendar world: Wednesday has an all-day event and a timed one between 12:00 and 18:00", () => {
    const wed = eventsOn(events, "2026-12-09");
    expect(wed.some((e) => e.allDay)).toBe(true);
    expect(wed.some((e) => !e.allDay && Date.parse(e.start) >= Date.parse("2026-12-09T12:00:00+03:00") && Date.parse(e.start) < Date.parse("2026-12-09T18:00:00+03:00"))).toBe(true);
  });
  it("calendar world: free 90-minute slots are computed from the events", () => {
    const truth = calendarGroundTruth(events);
    expect(truth["calendar.week.free_slots_90min"]).toContain("Monday 11:30-18:00");
    expect(truth["calendar.week.free_slots_90min"]).not.toContain("Tuesday 10:30");
    expect(Object.keys(truth)).toHaveLength(4);
  });
});
