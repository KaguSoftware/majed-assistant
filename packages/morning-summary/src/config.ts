import type { HostServices } from "@assistant/mcp-server";

/** The settings Majed can change, all in .env.local. */
export interface SummaryConfig {
  /** When the summary should arrive, 24-hour "HH:MM" in Europe/Istanbul. MORNING_SUMMARY_TIME, default 07:30. */
  time: string;
  /** If the Mac was asleep and wakes after this, today's summary is skipped instead of arriving stale. MORNING_SUMMARY_LATEST, default 11:00. */
  latest: string;
  /** Where the brain listens, for asking it to write the summary. BRAIN_PORT, default 8787. */
  brainUrl: string;
  /** The brain's local token. The route calls the brain as Majed with it; it never leaves this Mac. */
  token: string | undefined;
}

export const TIME_ZONE = "Europe/Istanbul";
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

export function loadSummaryConfig(host: Pick<HostServices, "env">): SummaryConfig {
  const pick = (name: string, fallback: string) => {
    const value = host.env(name)?.trim();
    return value && HHMM.test(value) ? value : fallback;
  };
  return {
    time: pick("MORNING_SUMMARY_TIME", "07:30"),
    latest: pick("MORNING_SUMMARY_LATEST", "11:00"),
    brainUrl: `http://127.0.0.1:${host.env("BRAIN_PORT") ?? "8787"}`,
    token: host.env("BRAIN_LOCAL_TOKEN"),
  };
}

/** "YYYY-MM-DD" and minutes since midnight, in Majed's time zone. */
export function localParts(now: Date): { day: string; minutes: number } {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(now);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "00";
  return { day: `${get("year")}-${get("month")}-${get("day")}`, minutes: Number(get("hour")) * 60 + Number(get("minute")) };
}

export const toMinutes = (hhmm: string): number => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3));
