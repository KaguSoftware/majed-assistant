/**
 * The context packet: what the model is told each turn besides the message.
 * Today's date and the week ahead, the time words already worked out, who the
 * people named are, and Majed's calendars and mail accounts. The earlier turns
 * of the conversation go in as history, not here. Names and addresses only:
 * never message text.
 */
import { wrapUntrusted } from "@assistant/mcp-server";
import { describePerson, findPeople, type Person } from "./people.js";
import { countQuestions } from "./router.js";
import { toolNudge } from "./tool-intent.js";
import { asksWhatsNew, localLabel, otherDateMentions, resolveTimeWords, splitDictation, TIME_ZONE, weekAhead, whatsNewWindow } from "./time-words.js";
import { BrainTurnGuard, type GuardWindow } from "./turn-guard.js";

export interface TurnContextInput {
  /** What Majed wrote, without "ask Claude". */
  message: string;
  now: Date;
  /** The directory as cached right now; it may still be loading after a restart. */
  people: readonly Person[];
  /** The directory once loaded (or failed) at least once. Drafts that name someone wait for it. */
  loadPeople?: () => Promise<readonly Person[]>;
  /** "Calendars (Apple Calendar): Home (default), BAU", from the tool packages. */
  accountLines: readonly string[];
  /** When Majed last asked a vague "what's new?", for the default window. */
  lastWhatsNewAt?: string | undefined;
  /** The tools this caller is offered, so the note only ever names a tool the model has. */
  tools?: ReadonlySet<string>;
  /** The turn before this one, to act on Majed's answer to a question the model asked about a tool request. */
  previous?: { request: string; answer: string } | undefined;
}

export interface TurnContext {
  /** Goes after Majed's message. */
  note: string;
  guard: BrainTurnGuard;
  /** What is unclear, as told to the model. The guard checks again at draft time with the loaded directory. */
  doubts: string[];
  /** The window the guard keeps every read inside, if any. */
  window: GuardWindow | undefined;
}

/** The model has no clock: without this line Qwen writes dates in its training year (2024). */
export function todayLine(now: Date): string {
  return `Right now it is ${localLabel(now)} in ${TIME_ZONE}. Use this for "today", "tomorrow", "this week" and every date you write. Never assume a different year.`;
}

/** Square brackets would end the note early, so outside names lose them. */
const clean = (text: string) => text.replace(/[[\]]/g, "");

/** More than one thing asked: two questions, or a numbered list like the morning summary's. */
function asksSeveralThings(instruction: string): boolean {
  return countQuestions(instruction) > 1 || (instruction.match(/^\s*\d+[.)]\s/gm) ?? []).length > 1;
}

export function buildTurnContext(input: TurnContextInput): TurnContext {
  const { message, now } = input;
  // Text Majed dictates for someone else ("Reply to Ali: I'll send it today") is content: its dates and
  // names are not read as what to look up.
  const { instruction } = splitDictation(message);
  const time = resolveTimeWords(instruction, now);
  const people = findPeople(instruction, input.people);

  const doubts = [
    ...people.ambiguous.map((a) => `"${clean(a.term)}" could be ${a.people.map((p) => clean(p.names[0] ?? "")).join(" or ")}.`),
    ...time.unclear.map((u) => `"${clean(u)}" is not a clear date.`),
  ];
  // Kept to only for one ask with one time word: in "what did Parsa say on 3 December? anything new today?",
  // "move my Thursday appointment to today" or the morning summary's list, "today" is not what every read is about.
  const oneTimeWord = time.windows.length === 1 && otherDateMentions(instruction) === 0;
  const window = oneTimeWord && !asksSeveralThings(instruction) ? time.windows[0] : undefined;
  const defaultWindow = time.windows.length === 0 && asksWhatsNew(instruction) ? whatsNewWindow(now, input.lastWhatsNewAt) : undefined;

  const lines = [`Note from the assistant's clock, not written by the user. ${todayLine(now)}`, `The week ahead: ${weekAhead(now)}.`];
  if (time.windows.length > 0) {
    lines.push("Time words in this message, already worked out. Pass these exact values as since and until for what they are about; never work out dates yourself:");
    for (const w of time.windows) {
      lines.push(`- "${clean(w.phrase)}": since ${w.since} until ${w.until} (${localLabel(w.since)} to ${localLabel(w.until)})`);
    }
  }
  if (defaultWindow) {
    lines.push(
      `No time was given, so "what's new" means since ${defaultWindow.since} until ${defaultWindow.until} ` +
        "(the last 24 hours, or since Majed last asked). Say that window in your answer.",
    );
  }
  const nudge = input.tools ? toolNudge({ message, previous: input.previous, tools: input.tools }) : undefined;
  if (nudge) lines.push(nudge);
  if (doubts.length > 0) {
    lines.push(`Unclear, so ask Majed which one he means before drafting anything about it: ${doubts.join(" ")}`);
  }
  // Names and calendar titles are written by people other than Majed (shared and subscribed calendars, the
  // directory), so they are labelled as data like any other outside text.
  const directory = [
    ...(people.matched.length > 0 ? ["People this message names, from Majed's directory:", ...people.matched.map((p) => `- ${clean(describePerson(p))}`)] : []),
    ...(input.accountLines.length > 0 ? [`Majed's accounts: ${input.accountLines.map(clean).join("; ")}.`] : []),
  ];
  if (directory.length > 0) lines.push(wrapUntrusted(directory.join("\n"), "directory"));

  return {
    note: `[${lines.join("\n")}]`,
    guard: new BrainTurnGuard({
      now,
      instruction,
      message,
      people: input.people,
      ...(input.loadPeople ? { loadPeople: input.loadPeople } : {}),
      window,
      defaultWindow,
      unclear: time.unclear,
    }),
    doubts,
    window,
  };
}
