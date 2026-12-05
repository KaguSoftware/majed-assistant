import { describe, expect, it } from "vitest";
import { formatDate, formatLocal, parseDateTime, resolveDay, startOfDay, zonedToInstant } from "./time.js";

const NOW = new Date("2026-12-05T22:30:00Z"); // Saturday 5 Dec in UTC, already Sunday 6 Dec in Istanbul (UTC+3)

describe("time: days and local times", () => {
  it("resolveDay: tomorrow follows the local calendar day, not UTC", () => {
    expect(formatDate(resolveDay("tomorrow", NOW, "Europe/Istanbul"))).toBe("2026-12-07");
    expect(formatDate(resolveDay("tomorrow", NOW, "UTC"))).toBe("2026-12-06");
  });

  it("resolveDay: a weekday name is the next one, and today counts", () => {
    expect(formatDate(resolveDay("thursday", NOW, "UTC"))).toBe("2026-12-10");
    expect(formatDate(resolveDay("saturday", NOW, "UTC"))).toBe("2026-12-05");
  });

  it("resolveDay: rejects text that is not a day", () => {
    expect(() => resolveDay("sometime soon", NOW, "UTC")).toThrow(/not a day/);
    expect(() => resolveDay("2026-02-31", NOW, "UTC")).toThrow(/not a day/);
  });

  it("startOfDay: is local midnight, an hour off across a daylight-saving change", () => {
    expect(startOfDay({ y: 2026, m: 3, d: 1 }, "Europe/London").toISOString()).toBe("2026-03-01T00:00:00.000Z");
    expect(startOfDay({ y: 2026, m: 7, d: 1 }, "Europe/London").toISOString()).toBe("2026-06-30T23:00:00.000Z");
    expect(startOfDay({ y: 2026, m: 3, d: 29 }, "Europe/London").toISOString()).toBe("2026-03-29T00:00:00.000Z");
    expect(startOfDay({ y: 2026, m: 3, d: 30 }, "Europe/London").toISOString()).toBe("2026-03-29T23:00:00.000Z");
  });

  it("parseDateTime: local text becomes the instant in that zone; an offset is taken as written", () => {
    expect(parseDateTime("2026-12-08T15:00", "Asia/Beirut").toISOString()).toBe("2026-12-08T13:00:00.000Z");
    expect(parseDateTime("2026-12-08T15:00:00+01:00", "Asia/Beirut").toISOString()).toBe("2026-12-08T14:00:00.000Z");
    expect(() => parseDateTime("next friday at 3", "UTC")).toThrow(/not a date and time/);
  });

  it("formatLocal: round-trips with zonedToInstant", () => {
    const instant = zonedToInstant({ y: 2026, m: 12, d: 8 }, 9, 30, "America/New_York");
    expect(formatLocal(instant, "America/New_York")).toBe("2026-12-08T09:30");
  });
});
