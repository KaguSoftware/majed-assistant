/**
 * "I don't know" in code, not in the prompt. The brain sets one of these on
 * every turn; the gateway runs it on every tool call, from Qwen and Claude
 * alike. It keeps reads inside the time window the brain worked out, and it
 * refuses a draft while what that draft is about is unclear, so the model has
 * to ask Majed first. Each doubt is about one person, one date or one lookup,
 * and only stops the drafts it is about. A doubt about who Majed means is
 * settled by Majed alone: never by the model's own lookups or guesses.
 */
import type { GuardedTool, ToolCallResult, TurnGuard } from "@assistant/mcp-server";
import { findPeople, namedAsTarget, type Person } from "./people.js";

export interface GuardWindow {
  since: string;
  until: string;
}

export interface BrainGuardOptions {
  now: Date;
  /** What Majed asked, without text he dictates for someone else. */
  instruction: string;
  /** All of Majed's message, dictated text included. */
  message: string;
  /** The directory as cached when the turn started; it may still be loading. */
  people: readonly Person[];
  /** The directory once it has loaded (or failed to) at least once. A draft that names someone waits for it. */
  loadPeople?: () => Promise<readonly Person[]>;
  /**
   * The window every read is kept inside: set only when the message is one ask with one time word. In a
   * list of asks, or with two time words, the windows go to the model in the note instead.
   */
  window?: GuardWindow | undefined;
  /** For a vague "what's new?": put on message and mail listings that gave no window, never on lookups of one person or chat. */
  defaultWindow?: GuardWindow | undefined;
  /** Vague date phrases in what Majed asked, like "the other day". */
  unclear?: readonly string[];
}

export type ReadVerdict = "found" | "empty" | "ambiguous";

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Keys that describe a result rather than hold it. */
const META_KEYS = new Set(["problems", "coverage", "candidates"]);
/** Input keys that say when, not what. */
const DATE_KEYS = new Set(["since", "until", "from", "to", "days"]);
/** Draft keys holding the text to send or save, which is never a target. */
const CONTENT_KEYS = new Set(["text", "body", "notes", "note", "message", "content", "title", "subject"]);
/** Draft keys that name who or where: a recipient, a chat, a channel. */
const NAME_KEYS = new Set(["chat", "person", "to", "recipient", "channel", "team", "contact", "name"]);
/** Draft keys that set when something happens. */
const WHEN_KEYS = new Set(["start", "end", "date", "due", "dueDate", "when", "time", "startDate", "endDate"]);
const MAX_WINDOW_MS = 62 * 86_400_000;
/** Draft keys that hold the id of what it acts on: ref, refs, id, threadId, taskId, milestoneId... */
const ID_KEY = /^(?:refs?|ids?)$|Ids?$/;

/**
 * Whether a read found something to act on. Empty lists and nulls are
 * nothing; a `candidates` list with several entries and no pick is ambiguous.
 */
export function judgeRead(result: ToolCallResult): ReadVerdict {
  if (!result.ok) return "empty";
  if (result.kind !== "read" || !isObject(result.output)) return "found";
  const output = result.output;
  const candidates = output["candidates"];
  const hasContent = Object.entries(output).some(
    ([key, value]) => !META_KEYS.has(key) && ((Array.isArray(value) && value.length > 0) || isObject(value)),
  );
  if (Array.isArray(candidates) && candidates.length > 1 && !hasContent) return "ambiguous";
  return hasContent ? "found" : "empty";
}

/** Every string in a value, lowercase, leaving out text to send. */
function strings(value: unknown, skip: ReadonlySet<string> = CONTENT_KEYS): string[] {
  if (typeof value === "string") return value.trim().length >= 2 ? [value.trim().toLowerCase()] : [];
  if (Array.isArray(value)) return value.flatMap((v) => strings(v, skip));
  if (isObject(value)) return Object.entries(value).flatMap(([k, v]) => (skip.has(k) ? [] : strings(v, skip)));
  return [];
}

const hasWord = (haystack: string, word: string) =>
  word.length > 0 && new RegExp(`(?<![\\p{L}\\p{N}])${word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}])`, "iu").test(haystack);
const overlaps = (a: string, b: string) => hasWord(a, b) || hasWord(b, a);
const namesOf = (p: Person) => [...p.names, ...(p.whatsapp ? [p.whatsapp] : [])].map((n) => n.toLowerCase());
/** Everything that can address a person: names, the WhatsApp chat (a name or a JID) and emails. */
const addressesOf = (p: Person) => [...namesOf(p), ...(p.emails ?? []).map((e) => e.toLowerCase())];
const firstName = (p: Person) => (p.names[0] ?? "").replace(/[[\]]/g, "");

/** A listing of messages or mail, not a lookup of one person, chat or subject. */
function isListing(args: Record<string, unknown>): boolean {
  return Object.entries(args).every(([key, value]) => {
    if (typeof value !== "string" || DATE_KEYS.has(key)) return true;
    // Gmail: only the inbox and unread operators.
    return key === "query" && /^(?:\s*(?:in|is|label|category):\S+)+\s*$/i.test(value);
  });
}

interface Read {
  source: string;
  targets: string[];
  verdict: ReadVerdict;
  /** The output, lowercase, to find the ids a later draft uses. */
  text: string;
}

export class BrainTurnGuard implements TurnGuard {
  private readonly reads: Read[] = [];

  constructor(private readonly options: BrainGuardOptions) {}

  input(tool: GuardedTool, input: unknown): unknown {
    if (tool.kind !== "read" || !tool.timeWindow) return input;
    const args = isObject(input) ? input : input === undefined || input === null ? {} : undefined;
    if (!args) return input;
    const { window, defaultWindow, now } = this.options;
    if (window) {
      const start = Date.parse(window.since);
      const end = Date.parse(window.until);
      // Messages cannot come from the future, so a window that has not started is left to the model (the
      // calendar works out "tomorrow" itself), and one longer than the tools allow is only in the note.
      if (start > now.getTime() || end - start > MAX_WINDOW_MS) return input;
      // One ask, one time word: every read stays inside that window. A narrower window inside it is kept;
      // anything reaching outside it, or missing an end, is pulled back to it.
      const at = (k: "since" | "until") => (typeof args[k] === "string" ? Date.parse(args[k]) : Number.NaN);
      const since = at("since") >= start && at("since") < end ? (args["since"] as string) : window.since;
      const until = at("until") <= end && at("until") > Date.parse(since) ? (args["until"] as string) : window.until;
      const { from: _from, to: _to, days: _days, ...rest } = args;
      return { ...rest, since, until };
    }
    const ownDates = [...DATE_KEYS].some((k) => args[k] !== undefined);
    if (defaultWindow && !ownDates && tool.privacy === "private" && isListing(args)) {
      return { ...args, since: defaultWindow.since, until: defaultWindow.until };
    }
    return input;
  }

  async refuseDraft(tool: GuardedTool, input: unknown): Promise<string | undefined> {
    const reason = await this.doubtFor(tool, input);
    if (reason === undefined) return undefined;
    return `Not drafted: ${reason} Ask Majed which one he means, or say you don't know, before drafting this.`;
  }

  observe(tool: GuardedTool, result: ToolCallResult, input: unknown): void {
    if (tool.kind !== "read") return;
    const verdict = judgeRead(result);
    const targets = isObject(input) ? strings(Object.fromEntries(Object.entries(input).filter(([k]) => !DATE_KEYS.has(k))), new Set()) : [];
    const text = verdict === "found" && result.ok && result.kind === "read" ? JSON.stringify(result.output).slice(0, 100_000).toLowerCase() : "";
    this.reads.push({ source: tool.source, targets, verdict, text });
  }

  private async doubtFor(tool: GuardedTool, input: unknown): Promise<string | undefined> {
    const args = isObject(input) ? input : {};
    const said = strings(args);
    const names = Object.entries(args).flatMap(([k, v]) => (NAME_KEYS.has(k) ? strings(v, new Set()) : []));

    const person = await this.personDoubt(tool, said, names);
    if (person) return person;
    // A vague date matters to a draft that sets a date, or that acts on an event or record found by id (which
    // the date was meant to pick out). A reply to a named chat is not about it.
    const unclear = this.options.unclear ?? [];
    const byId = tool.changesExisting && names.length === 0;
    if (unclear.length > 0 && (byId || Object.keys(args).some((k) => WHEN_KEYS.has(k)))) {
      return `"${unclear[0]}" is not a clear date.`;
    }
    if (!tool.changesExisting) return undefined;
    const fromSource = this.reads.filter((r) => r.source === tool.source);
    if (names.length > 0) {
      // Only a lookup of this same chat or person counts: an empty search for someone else says nothing about it.
      const last = fromSource.filter((r) => r.targets.some((t) => names.some((n) => overlaps(t, n)))).at(-1);
      return last ? this.readDoubt(tool.source, last.verdict) : undefined;
    }
    // Drafts that name an event, thread or task by id: fine when a lookup this turn showed every id it names.
    // Only id arguments count: a calendar or account name also shows up in listings, but picks out nothing.
    const ids = Object.entries(args).flatMap(([k, v]) => (ID_KEY.test(k) ? strings(v, new Set()) : [])).filter((s) => s.length >= 4);
    if (ids.length > 0 && ids.every((id) => fromSource.some((r) => r.verdict === "found" && r.text.includes(id)))) return undefined;
    const last = fromSource.at(-1);
    return last ? this.readDoubt(tool.source, last.verdict) : undefined;
  }

  /**
   * Who the draft is for, against the people directory. Only Majed's words can settle a name two people
   * share: the model writing a full name, or looking one of them up, does not.
   */
  private async personDoubt(tool: GuardedTool, said: string[], names: string[]): Promise<string | undefined> {
    // A draft that acts on something existing, or is addressed to someone (a name, an email, a chat id).
    const addressed = names.length > 0 || said.some((s) => s.includes("@"));
    if (!tool.changesExisting && !addressed) return undefined;
    // Right after a restart the directory may still be loading: such a draft waits for it (for a few seconds at most).
    const people = this.options.loadPeople ? await this.options.loadPeople() : this.options.people;
    if (people.length === 0) return undefined;
    const message = this.options.message.toLowerCase();
    // 1. Majed asked for an action for a name that fits two people. Until he says which, every such draft is
    //    refused, however it names its target (a name, a chat id, a thread id): the model cannot pick for him.
    //    The one exception is a draft clearly for someone else he named in the same message.
    const doubts = findPeople(this.options.instruction, people).ambiguous;
    if (doubts.length > 0) {
      const unsure = new Set(doubts.flatMap((d) => d.people));
      // Only what Majed asked counts here, never the text he dictates: "see you Sunday" names nobody.
      const instruction = this.options.instruction;
      const named = people.filter((p) => !unsure.has(p) && p.names.some((n) => hasWord(instruction.toLowerCase(), n.toLowerCase())));
      // Every word of either ambiguous person's names: a target sharing one ("Aydin abi") may be one of them.
      const theirWords = new Set([...unsure].flatMap((p) => namesOf(p).flatMap((n) => n.split(/[\s@.]+/))).filter((w) => w.length >= 2));
      const clearlyOther = (target: string): boolean => {
        const owner = people.find((p) => addressesOf(p).includes(target));
        if (owner) return named.includes(owner);
        // Not in the directory: only a plain name Majed wrote as who an action is for, sharing no word with a Kemal.
        const plain = /^[\p{L}][\p{L}\s'’.-]*$/u.test(target);
        const words = target.split(/[\s'’.-]+/).filter(Boolean);
        return plain && namedAsTarget(instruction, target) && !words.some((w) => theirWords.has(w));
      };
      const targets = said;
      if (targets.length === 0 || !targets.every(clearlyOther)) {
        const doubt = doubts[0]!;
        return `"${doubt.term}" could be ${doubt.people.map(firstName).join(" or ")}.`;
      }
    }
    // 2. The draft's own recipient is a name two people share, and nothing Majed wrote says which one.
    for (const name of names) {
      const candidates = people.filter((p) => namesOf(p).includes(name));
      if (candidates.length < 2) continue;
      const own = (p: Person) => namesOf(p).filter((n) => !candidates.some((q) => q !== p && namesOf(q).includes(n)));
      const pinned = candidates.filter((p) => own(p).some((n) => hasWord(message, n)));
      if (pinned.length !== 1) return `"${name}" could be ${candidates.map(firstName).join(" or ")}.`;
    }
    return undefined;
  }

  private readDoubt(source: string, verdict: ReadVerdict): string | undefined {
    if (verdict === "empty") return `the ${source} lookup for this found nothing that matches.`;
    if (verdict === "ambiguous") return `the ${source} lookup for this matched more than one.`;
    return undefined;
  }
}
