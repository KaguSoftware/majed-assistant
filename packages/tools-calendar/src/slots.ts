import { addDays, formatDate, formatLocal, parseClock, zonedToInstant, type LocalDate } from "./time.js";

export interface Interval {
  start: Date;
  end: Date;
}

export interface Slot {
  date: string;
  start: string;
  end: string;
  minutes: number;
}

export function mergeIntervals(intervals: readonly Interval[]): Interval[] {
  const sorted = [...intervals].sort((a, b) => a.start.getTime() - b.start.getTime());
  const merged: Interval[] = [];
  for (const next of sorted) {
    const last = merged[merged.length - 1];
    if (last && next.start.getTime() <= last.end.getTime()) {
      if (next.end.getTime() > last.end.getTime()) last.end = next.end;
    } else {
      merged.push({ start: next.start, end: next.end });
    }
  }
  return merged;
}

const FIVE_MINUTES = 5 * 60_000;

/**
 * Free stretches of at least `minutes` inside the daily window, day by day.
 * Today's window starts at the next five minutes, so a slot is never in the past.
 */
export function findFreeSlots(options: {
  days: readonly LocalDate[];
  busy: readonly Interval[];
  tz: string;
  dayStart: string;
  dayEnd: string;
  minutes: number;
  now: Date;
  limit: number;
}): Slot[] {
  const { tz, minutes, now } = options;
  const open = parseClock(options.dayStart);
  const close = parseClock(options.dayEnd);
  const busy = mergeIntervals(options.busy);
  const slots: Slot[] = [];

  for (const day of options.days) {
    let windowStart = zonedToInstant(day, open.h, open.mi, tz);
    const windowEnd = close.h === 24 ? zonedToInstant(addDays(day, 1), 0, 0, tz) : zonedToInstant(day, close.h, close.mi, tz);
    if (now.getTime() > windowStart.getTime()) {
      windowStart = new Date(Math.ceil(now.getTime() / FIVE_MINUTES) * FIVE_MINUTES);
    }
    let cursor = windowStart;
    const emit = (end: Date) => {
      const length = Math.floor((end.getTime() - cursor.getTime()) / 60_000);
      if (length >= minutes) {
        slots.push({ date: formatDate(day), start: formatLocal(cursor, tz), end: formatLocal(end, tz), minutes: length });
      }
    };
    for (const block of busy) {
      if (block.end.getTime() <= cursor.getTime()) continue;
      if (block.start.getTime() >= windowEnd.getTime()) break;
      if (block.start.getTime() > cursor.getTime()) emit(block.start);
      if (block.end.getTime() > cursor.getTime()) cursor = block.end;
    }
    if (cursor.getTime() < windowEnd.getTime()) emit(windowEnd);
    if (slots.length >= options.limit) return slots.slice(0, options.limit);
  }
  return slots;
}
