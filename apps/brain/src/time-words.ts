/**
 * Time words, worked out by the brain instead of the model. "today" is local
 * midnight to the next midnight in Majed's time zone, "this week" is Monday to
 * Monday, and so on. A small model is bad at date maths; this file is not.
 */

export const TIME_ZONE = "Europe/Istanbul";

/** One resolved time word. `since` is inclusive, `until` exclusive, both ISO instants. */
export interface TimeWindow {
  phrase: string;
  since: string;
  until: string;
}

export interface TimeWords {
  windows: TimeWindow[];
  /** Phrases that name a time without pinning it down, like "the other day". */
  unclear: string[];
}

interface LocalDay {
  y: number;
  m: number;
  d: number;
}

const DAY_MS = 86_400_000;

function parts(instant: Date, tz: string): LocalDay & { hour: number; minute: number; weekday: number } {
  const fields = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    weekday: "short",
    hourCycle: "h23",
  }).formatToParts(instant);
  const get = (type: string) => fields.find((f) => f.type === type)?.value ?? "";
  const weekday = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].indexOf(get("weekday"));
  return { y: Number(get("year")), m: Number(get("month")), d: Number(get("day")), hour: Number(get("hour")), minute: Number(get("minute")), weekday };
}

/** The instant a local wall-clock time happens in `tz`. */
export function localInstant(day: LocalDay, hour: number, tz: string): Date {
  const wall = Date.UTC(day.y, day.m - 1, day.d, hour);
  let guess = wall;
  // Two rounds settle the offset, daylight saving changes included.
  for (let i = 0; i < 2; i++) {
    const p = parts(new Date(guess), tz);
    const shown = Date.UTC(p.y, p.m - 1, p.d, p.hour, p.minute);
    guess += wall - shown;
  }
  return new Date(guess);
}

function addDays(day: LocalDay, n: number): LocalDay {
  const t = new Date(Date.UTC(day.y, day.m - 1, day.d + n));
  return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate() };
}

const WEEKDAYS: Record<string, number> = { monday: 0, tuesday: 1, wednesday: 2, thursday: 3, friday: 4, saturday: 5, sunday: 6 };
const UNITS: Record<string, number> = { hour: 3_600_000, day: DAY_MS, week: 7 * DAY_MS };
const WORD_NUMBERS: Record<string, number> = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, ten: 10, fourteen: 14 };

type Resolver = (match: RegExpExecArray) => [Date, Date];

/** Not a letter or digit on either side, so "today" never matches inside another word. */
const word = (body: string) => new RegExp(`(?<![\\p{L}\\p{N}])(?:${body})(?![\\p{L}\\p{N}])`, "giu");

const UNCLEAR = word(
  "recently|lately|the other day|the other week|a while (?:ago|back)|some ?time ago|a few days ago|a couple of days ago|geçenlerde|son zamanlarda|مؤخرا|مؤخراً|من فترة",
);

/** Resolves every time word in `text` against `now`. */
export function resolveTimeWords(text: string, now: Date, tz: string = TIME_ZONE): TimeWords {
  const p = parts(now, tz);
  const today: LocalDay = { y: p.y, m: p.m, d: p.d };
  const at = (day: LocalDay, hour = 0) => localInstant(day, hour, tz);
  const monday = addDays(today, -p.weekday);
  const firstOfMonth = (offset: number): LocalDay => {
    const t = new Date(Date.UTC(p.y, p.m - 1 + offset, 1));
    return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: 1 };
  };
  const day = (offset: number): [Date, Date] => [at(addDays(today, offset)), at(addDays(today, offset + 1))];

  // Named periods: "this morning", "last week" and the like. Also used for "since <period>", which runs until now.
  const periods: Array<[string, () => [Date, Date]]> = [
    ["this morning|bu sabah|هذا الصباح", () => [at(today), at(today, 12)]],
    ["this afternoon|bu öğleden sonra", () => [at(today, 12), at(today, 18)]],
    ["this evening|tonight|bu akşam|الليلة", () => [at(today, 18), at(addDays(today, 1))]],
    ["today|bugün(?:kü)?|اليوم", () => day(0)],
    ["yesterday|dün(?:kü)?|أمس|امس|البارحة", () => day(-1)],
    ["tomorrow|yarın(?:ki)?|غدا|غداً|بكرة", () => day(1)],
    ["this week|bu hafta|هذا الأسبوع|هذا الاسبوع", () => [at(monday), at(addDays(monday, 7))]],
    ["last week|geçen hafta|الأسبوع الماضي|الاسبوع الماضي", () => [at(addDays(monday, -7)), at(monday)]],
    ["next week|gelecek hafta|haftaya|الأسبوع القادم|الاسبوع القادم", () => [at(addDays(monday, 7)), at(addDays(monday, 14))]],
    ["this month|bu ay|هذا الشهر", () => [at(firstOfMonth(0)), at(firstOfMonth(1))]],
    ["last month|geçen ay|الشهر الماضي", () => [at(firstOfMonth(-1)), at(firstOfMonth(0))]],
    ["next month|gelecek ay|الشهر القادم", () => [at(firstOfMonth(1)), at(firstOfMonth(2))]],
    ["this year|bu yıl|bu sene|هذه السنة|هذا العام", () => [at({ y: p.y, m: 1, d: 1 }), at({ y: p.y + 1, m: 1, d: 1 })]],
    ["last year|geçen yıl|geçen sene|السنة الماضية|العام الماضي", () => [at({ y: p.y - 1, m: 1, d: 1 }), at({ y: p.y, m: 1, d: 1 })]],
  ];
  // Only periods that have started: "since tomorrow" is not a window.
  const sincePeriod = word(`since (${periods.filter(([body]) => !/^(?:tomorrow|next )/.test(body)).map(([body]) => body).join("|")})`);

  // Longer phrases first: once a span is used, shorter phrases inside it are skipped.
  const rules: Array<[RegExp, Resolver]> = [
    [word("since (monday|tuesday|wednesday|thursday|friday|saturday|sunday)"), (m) => {
      const wanted = WEEKDAYS[(m[1] ?? "").toLowerCase()] ?? 0;
      return [at(addDays(today, -((p.weekday - wanted + 7) % 7))), now];
    }],
    [word("since yesterday|dünden beri|منذ (?:أمس|امس)"), () => [at(addDays(today, -1)), now]],
    [word("(?:in )?the (?:last|past) (\\d+|a|an|one|two|three|four|five|six|seven|ten|fourteen) (hour|day|week)s?|(?:last|past) (\\d+) (hour|day|week)s?"), (m) => {
      const count = m[1] ?? m[3] ?? "1";
      const unit = UNITS[(m[2] ?? m[4] ?? "day").toLowerCase()] ?? DAY_MS;
      const n = /^\d+$/.test(count) ? Number(count) : (WORD_NUMBERS[count.toLowerCase()] ?? 1);
      return [new Date(now.getTime() - n * unit), now];
    }],
    [sincePeriod, (m) => {
      const inner = m[1] ?? "";
      const period = periods.find(([body]) => new RegExp(`^(?:${body})$`, "iu").test(inner));
      return [period ? period[1]()[0] : now, now];
    }],
    // "in the last week", "the past day": one unit counted back from now. Bare "last week" stays Monday to Monday.
    [word("(?:(?:in|over|during) )?the past (hour|day|week)|(?:in|over|during) the last (hour|day|week)"), (m) => {
      const unit = UNITS[(m[1] ?? m[2] ?? "day").toLowerCase()] ?? DAY_MS;
      return [new Date(now.getTime() - unit), now];
    }],
    ...periods.map(([body, resolve]): [RegExp, Resolver] => [word(body), resolve]),
  ];

  const used: Array<[number, number]> = [];
  const overlaps = (start: number, end: number) => used.some(([a, b]) => start < b && end > a);
  const found: Array<TimeWindow & { at: number }> = [];
  for (const [pattern, resolve] of rules) {
    for (const match of text.matchAll(pattern)) {
      const start = match.index;
      const end = start + match[0].length;
      if (overlaps(start, end)) continue;
      used.push([start, end]);
      const [since, until] = resolve(match as RegExpExecArray);
      found.push({ phrase: match[0], since: since.toISOString(), until: until.toISOString(), at: start });
    }
  }
  const windows: TimeWindow[] = [];
  for (const w of found.sort((a, b) => a.at - b.at)) {
    if (!windows.some((x) => x.since === w.since && x.until === w.until)) windows.push({ phrase: w.phrase, since: w.since, until: w.until });
  }
  const unclear = [...new Set([...text.matchAll(UNCLEAR)].map((m) => m[0]))];
  return { windows, unclear };
}

/** "Monday, 7 December 2026, 00:00", for the note the model reads. */
export function localLabel(instant: Date | string, tz: string = TIME_ZONE): string {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: tz,
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  })
    .format(new Date(instant))
    .replace(/,? (?:at )?(\d\d:\d\d)$/, ", $1");
}

/** The next seven days after today, "Tuesday 8 December, ...", so "Friday" points at the right date. */
export function weekAhead(now: Date, tz: string = TIME_ZONE): string {
  const p = parts(now, tz);
  const days: string[] = [];
  for (let i = 1; i <= 7; i++) {
    const day = addDays({ y: p.y, m: p.m, d: p.d }, i);
    days.push(
      new Intl.DateTimeFormat("en-GB", { timeZone: tz, weekday: "long", day: "numeric", month: "long", year: "numeric" })
        .format(localInstant(day, 12, tz))
        .replace(",", ""),
    );
  }
  return days.join("; ");
}

// Only the vague catch-up questions, said on their own: "any messages from Parsa?" names a person and is not one.
const WHATS_NEW =
  /(?<![\p{L}\p{N}])(?:what'?s new|what is new|anything new|any news|what did i miss|catch me up|any (?:new )?messages|new messages|any updates|ne var ne yok|yeni mesaj(?:lar)?(?: var mı)?|ماذا فاتني|هل من جديد|أي جديد|اي جديد)(?:\s+(?:on|in) (?:whatsapp|mail|email|teams))?\s*[?.!؟]*\s*$/iu;

/** A vague "what's new?": the brain gives it a default window instead of "everything unread". */
export function asksWhatsNew(text: string): boolean {
  return text
    .split(/(?<=[?.!؟])\s+|\n/)
    .some((sentence) => WHATS_NEW.test(sentence.trim().replace(/^(?:and|also|so|ok|okay|hey)\s+/i, "")));
}

/** The text of the clause that ends at `index`: from the last sentence break before it. */
function clauseBefore(text: string, index: number): string {
  return text.slice(clauseStartBefore(text, index), index).trim();
}

/** Where the clause ending at `index` starts: just after the last sentence break before it. */
function clauseStartBefore(text: string, index: number): number {
  const before = text.slice(0, index);
  return Math.max(before.lastIndexOf("."), before.lastIndexOf("?"), before.lastIndexOf("!"), before.lastIndexOf("\n"), before.lastIndexOf("؟")) + 1;
}

/**
 * A drafting verb and who it is for, ending the clause: "reply to Kemal on WhatsApp", "tell Leyla",
 * "message Parsa", "write to Ali", Turkish "Leyla'ya yaz", Arabic "قل لليلى". "reply" alone has no target.
 */
const DRAFTING_TARGET =
  /(?:^|\s)(?:(?:please\s+)?(?:reply|respond|answer|write|send(?: a message)?)\s+(?:back\s+)?to\s+(?:[^\s:]+\s+){0,4}[^\s:]+|(?:please\s+)?(?:tell|message|text|email|mail|ping|dm)\s+(?!me$)(?:[^\s:]+\s+){0,4}[^\s:]+|[^\s:]+['’][\p{L}]{1,4}\s+(?:yaz|söyle|de|cevap ver|mesaj at|yanıt ver)|(?:قل|اكتب|رد على|ارسل)\s+[^:]{1,60})$/iu;

const OTHER_DATES = word(
  [
    "monday|tuesday|wednesday|thursday|friday|saturday|sunday",
    "pazartesi|salı|çarşamba|perşembe|cuma|cumartesi|pazar",
    "الاثنين|الثلاثاء|الأربعاء|الخميس|الجمعة|السبت|الأحد",
    "\\d{1,2}(?:st|nd|rd|th)?\\s+(?:of\\s+)?(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*",
    "(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\\s+\\d{1,2}(?:st|nd|rd|th)?",
    "\\d{4}-\\d{2}-\\d{2}",
  ].join("|"),
);

/** "3.12", "3/12/2026": numbers with a dot or slash, which may be a date, a clock time, a version or a room. */
const NUMERIC_DATE = /(?<![\p{L}\p{N}.:/])(\d{1,2})([./])(\d{1,2})(?:[./](\d{2,4}))?(?![\p{N}])/gu;
/** A clock time: after "at", "saat" or "الساعة", or with a Turkish time suffix ("10.30'da"). */
const CLOCK_BEFORE = /(?:\bat|\bsaat|الساعة|\bfrom|\buntil|\bby)\s*$/iu;
const CLOCK_AFTER = /^['’](?:da|de|ta|te|dan|den|tan|ten)(?![\p{L}])/iu;
/** A word that says a date follows: "on 3.12", "the 3.12", Arabic "يوم 3.12", Turkish "tarih 3.12". */
const DATE_BEFORE = /(?:\bon|\bthe|\bdue|يوم|في|\btarih(?:i|inde)?)\s*$/iu;

/**
 * A dotted number is a date only with a date word before it or a year after it ("version 2.1", "room 4.12" and
 * "at 10.30" are not); a slashed one is a date when the day and month are valid.
 */
function numericDates(text: string): number {
  let count = 0;
  for (const m of text.matchAll(NUMERIC_DATE)) {
    const day = Number(m[1]);
    const month = Number(m[3]);
    const valid = day >= 1 && day <= 31 && month >= 1 && month <= 12;
    if (!valid) continue;
    const before = text.slice(0, m.index);
    const after = text.slice(m.index + m[0].length);
    if (m[4] !== undefined) count += 1;
    else if (CLOCK_BEFORE.test(before) || CLOCK_AFTER.test(after)) continue;
    else if (m[2] === "/" || DATE_BEFORE.test(before)) count += 1;
  }
  return count;
}

/**
 * Dates the brain does not turn into windows itself: weekday names and calendar dates ("Thursday",
 * "3 December", "3.12"). Counted so "Move my Thursday appointment to today" is not read as one time word.
 * Clock times ("at 10.30") are not dates.
 */
export function otherDateMentions(text: string): number {
  const named = [...text.matchAll(OTHER_DATES)].filter((m) => !/^since\s/i.test(text.slice(Math.max(0, m.index - 6), m.index + 1))).length;
  return named + numericDates(text);
}

/** The year an instant falls in, in Majed's time zone. */
export function localYear(instant: string | Date, tz: string = TIME_ZONE): number {
  return Number(new Intl.DateTimeFormat("en-GB", { timeZone: tz, year: "numeric" }).format(new Date(instant)));
}

/**
 * What Majed asks, apart from text he dictates for someone else. In "Reply to Ali: I'll send it today",
 * "today" is part of the reply, not a time to look in, and "lately" in "tell her I've been busy lately"
 * is not a vague date. Dictated text starts after a colon that follows a drafting verb and who it is for
 * ("reply to Ali:", "tell Leyla:", "Leyla'ya yaz:"), or after "saying", "tell him", "let her know" and the
 * like. A bare colon ("Hey: did Kemal write today?", "Note: delete ...") is not dictation.
 */
export function splitDictation(message: string): { instruction: string; dictated: string } {
  const colons = [...message.matchAll(/(?<!\d)\s*:(?!\d)\s*/g)].filter((m) => DRAFTING_TARGET.test(clauseBefore(message, m.index)));
  if (colons.length > 1) {
    // "Reply to Kemal: see you Sunday. And reply to Nora: ok": each later "reply to X" is asked again, so it
    // belongs to the request; only the text after each colon, up to the next such clause, is dictated.
    const instruction: string[] = [];
    const dictated: string[] = [];
    let from = 0;
    colons.forEach((m, i) => {
      const clauseStart = i === 0 ? 0 : clauseStartBefore(message, m.index);
      if (i > 0) dictated.push(message.slice(from, clauseStart));
      instruction.push(message.slice(clauseStart, m.index));
      from = m.index + m[0].length;
    });
    dictated.push(message.slice(from));
    const join = (parts: string[], by: string) => parts.map((p) => p.trim()).filter(Boolean).join(by);
    return { instruction: join(instruction, ". "), dictated: join(dictated, " ") };
  }
  const colon = colons[0] ?? null;
  const said =
    /(?<![\p{L}])(?:saying|that says|which says|tell (?!me\b|you\b|us\b)[\p{L}'-]+(?: that)?|let (?!me\b)[\p{L}'-]+ know(?: that)?|(?:^|(?<=[,.;!?]\s*)|(?<=\band\s))(?:say|write)(?: that)?|de ki|yaz ki|قل له|قل لها|قولي له)(?![\p{L}])\s*/iu.exec(
      message,
    );
  // "reply to X:" is the surest sign, so a colon after a drafting verb wins over the word forms.
  const cut = colon ?? said;
  if (!cut) return { instruction: message, dictated: "" };
  return {
    instruction: message.slice(0, cut.index + (cut === said ? cut[0].length : 0)).trim(),
    dictated: message.slice(cut.index + cut[0].length).replace(/^[\s:]+/, "").trim(),
  };
}

/**
 * The default window for a vague "what's new?": the last 24 hours, or the time
 * since Majed last asked, whichever is shorter.
 */
export function whatsNewWindow(now: Date, lastAskedAt: string | undefined): TimeWindow {
  const dayAgo = now.getTime() - DAY_MS;
  const last = lastAskedAt ? Date.parse(lastAskedAt) : Number.NaN;
  const since = Number.isFinite(last) && last > dayAgo && last < now.getTime() ? last : dayAgo;
  return { phrase: "what's new", since: new Date(since).toISOString(), until: now.toISOString() };
}
