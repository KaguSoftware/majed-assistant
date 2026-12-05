/**
 * Time zones and day arithmetic, with no dependencies. Everything the models
 * say about time is local to one time zone (Majed's), so "tomorrow" and
 * "14:00" mean the same thing here as on his calendar.
 */

export interface LocalDate {
  y: number;
  m: number;
  d: number;
}

const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"] as const;

export function systemTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

interface Parts extends LocalDate {
  h: number;
  mi: number;
  s: number;
  weekday: number;
}

function partsOf(instant: Date, tz: string): Parts {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
    weekday: "short",
  }).formatToParts(instant);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return {
    y: Number(get("year")),
    m: Number(get("month")),
    d: Number(get("day")),
    h: Number(get("hour")),
    mi: Number(get("minute")),
    s: Number(get("second")),
    weekday: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(get("weekday")),
  };
}

/** The instant at which the wall clock in `tz` reads this date and time. */
export function zonedToInstant(date: LocalDate, hour: number, minute: number, tz: string): Date {
  const guess = Date.UTC(date.y, date.m - 1, date.d, hour, minute);
  const offsetAt = (ms: number) => {
    const p = partsOf(new Date(ms), tz);
    return Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, p.s) - Math.floor(ms / 1000) * 1000;
  };
  let result = guess - offsetAt(guess);
  const second = offsetAt(result);
  if (guess - second !== result) result = guess - second; // across a daylight-saving change
  return new Date(result);
}

export function addDays(date: LocalDate, days: number): LocalDate {
  const moved = new Date(Date.UTC(date.y, date.m - 1, date.d + days));
  return { y: moved.getUTCFullYear(), m: moved.getUTCMonth() + 1, d: moved.getUTCDate() };
}

export function localDateOf(instant: Date, tz: string): LocalDate {
  const { y, m, d } = partsOf(instant, tz);
  return { y, m, d };
}

export function formatDate({ y, m, d }: LocalDate): string {
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

export function parseDate(text: string): LocalDate | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!match) return undefined;
  const date = { y: Number(match[1]), m: Number(match[2]), d: Number(match[3]) };
  const check = addDays(date, 0);
  return check.y === date.y && check.m === date.m && check.d === date.d ? date : undefined;
}

export function weekdayOf(date: LocalDate): number {
  return new Date(Date.UTC(date.y, date.m - 1, date.d)).getUTCDay();
}

/**
 * "today", "tomorrow", "yesterday", a weekday name (the next one, today
 * included) or YYYY-MM-DD.
 */
export function resolveDay(spec: string, now: Date, tz: string): LocalDate {
  const text = spec.trim().toLowerCase();
  const today = localDateOf(now, tz);
  if (text === "today") return today;
  if (text === "tomorrow") return addDays(today, 1);
  if (text === "yesterday") return addDays(today, -1);
  const weekday = WEEKDAYS.indexOf(text as (typeof WEEKDAYS)[number]);
  if (weekday >= 0) return addDays(today, (weekday - weekdayOf(today) + 7) % 7);
  const date = parseDate(text);
  if (!date) {
    throw new Error(`"${spec}" is not a day. Use today, tomorrow, a weekday name, or YYYY-MM-DD.`);
  }
  return date;
}

/** "09:30" to hour and minute. "24:00" is allowed as an end of day. */
export function parseClock(text: string): { h: number; mi: number } {
  const match = /^(\d{1,2}):(\d{2})$/.exec(text);
  const h = Number(match?.[1]);
  const mi = Number(match?.[2]);
  if (!match || mi > 59 || h > 24 || (h === 24 && mi > 0)) throw new Error(`"${text}" is not a time of day. Use HH:MM.`);
  return { h, mi };
}

/** Start of a local day. */
export function startOfDay(date: LocalDate, tz: string): Date {
  return zonedToInstant(date, 0, 0, tz);
}

/** Local time as the models see it: YYYY-MM-DDTHH:mm. */
export function formatLocal(instant: Date, tz: string): string {
  const p = partsOf(instant, tz);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${formatDate(p)}T${pad(p.h)}:${pad(p.mi)}`;
}

/**
 * Reads a time from a model. `YYYY-MM-DDTHH:mm` is local to `tz`; a value
 * with an offset or Z is taken as written.
 */
export function parseDateTime(text: string, tz: string): Date {
  const local = /^(\d{4}-\d{2}-\d{2})[T ](\d{1,2}):(\d{2})(?::\d{2})?$/.exec(text.trim());
  if (local) {
    const date = parseDate(local[1] ?? "");
    const { h, mi } = parseClock(`${local[2]}:${local[3]}`);
    if (date && h < 24) return zonedToInstant(date, h, mi, tz);
  } else if (/(Z|[+-]\d{2}:?\d{2})$/.test(text.trim())) {
    const instant = new Date(text.trim());
    if (!Number.isNaN(instant.getTime())) return instant;
  }
  throw new Error(`"${text}" is not a date and time. Use YYYY-MM-DDTHH:mm in local time, for example 2026-12-08T15:00.`);
}

/** "Sun 6 Dec, 14:00 to 15:00" for the approval card. */
export function describeRange(start: Date, end: Date, allDay: boolean, tz: string): string {
  const day = (d: Date) => new Intl.DateTimeFormat("en-GB", { timeZone: tz, weekday: "short", day: "numeric", month: "short", year: "numeric" }).format(d);
  const clock = (d: Date) => new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(d);
  if (allDay) {
    const last = end.getTime() > start.getTime() ? end : start;
    return formatDate(localDateOf(last, tz)) === formatDate(localDateOf(start, tz))
      ? `${day(start)}, all day`
      : `${day(start)} to ${day(last)}, all day`;
  }
  const sameDay = formatDate(localDateOf(start, tz)) === formatDate(localDateOf(end, tz));
  return sameDay
    ? `${day(start)}, ${clock(start)} to ${clock(end)} (${tz})`
    : `${day(start)} ${clock(start)} to ${day(end)} ${clock(end)} (${tz})`;
}
