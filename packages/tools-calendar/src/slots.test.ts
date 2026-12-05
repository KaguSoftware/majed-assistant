import { describe, expect, it } from "vitest";
import { findFreeSlots } from "./slots.js";

const day = { y: 2026, m: 12, d: 8 };
const at = (hhmm: string) => new Date(`2026-12-08T${hhmm}:00Z`);
const base = { days: [day], tz: "UTC", dayStart: "09:00", dayEnd: "18:00", minutes: 30, now: at("00:00"), limit: 50 };

describe("free slots: gaps in the diary", () => {
  it("an empty day is one slot across the daily window", () => {
    expect(findFreeSlots({ ...base, busy: [] })).toEqual([
      { date: "2026-12-08", start: "2026-12-08T09:00", end: "2026-12-08T18:00", minutes: 540 },
    ]);
  });

  it("meetings split the day and gaps shorter than the request are dropped", () => {
    const slots = findFreeSlots({
      ...base,
      minutes: 45,
      busy: [
        { start: at("10:00"), end: at("11:00") },
        { start: at("11:20"), end: at("13:00") },
        { start: at("12:00"), end: at("12:30") }, // inside the one above
      ],
    });
    expect(slots.map((s) => [s.start.slice(11), s.end.slice(11)])).toEqual([
      ["09:00", "10:00"],
      ["13:00", "18:00"],
    ]);
  });

  it("an event that runs past the window or starts before it only blocks what it covers", () => {
    const slots = findFreeSlots({
      ...base,
      busy: [
        { start: at("08:00"), end: at("09:30") },
        { start: at("17:00"), end: at("20:00") },
      ],
    });
    expect(slots.map((s) => [s.start.slice(11), s.end.slice(11)])).toEqual([["09:30", "17:00"]]);
  });

  it("today starts at the next five minutes, never in the past", () => {
    const slots = findFreeSlots({ ...base, now: at("14:02"), busy: [] });
    expect(slots[0]?.start).toBe("2026-12-08T14:05");
  });

  it("a day that has already ended has no slots", () => {
    expect(findFreeSlots({ ...base, now: at("19:00"), busy: [] })).toEqual([]);
  });

  it("stops at the limit", () => {
    const days = [0, 1, 2, 3].map((n) => ({ y: 2026, m: 12, d: 8 + n }));
    expect(findFreeSlots({ ...base, days, now: new Date("2026-12-01T00:00:00Z"), busy: [], limit: 2 })).toHaveLength(2);
  });
});
