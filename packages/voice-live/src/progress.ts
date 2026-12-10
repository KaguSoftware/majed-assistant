/**
 * Spoken progress while a turn is busy with tools, so a slow mail search or a Claude hand-off is never dead air.
 *
 * The brain reports a tool only once it has finished (`tool.call`), so the lines say what was just done
 * ("Checked your mail.") rather than what is starting. Quiet stretches get a short "still on it" line, spaced
 * out more and more on long jobs so a three-minute Claude task does not repeat itself every few seconds.
 *
 * Nothing is said in the first few seconds of a turn: a quick answer stays a quick answer. Progress lines are
 * not part of the answer, so they never go into the turn's text or the spoken-text report.
 */

export interface ProgressTiming {
  /** Quiet time before the first progress line of a turn. */
  readonly firstMs: number;
  /** Quiet time before the second line; each later gap is 1.5 times the one before, up to `maxMs`. */
  readonly repeatMs: number;
  readonly maxMs: number;
  /** How often the quiet time is checked. */
  readonly tickMs: number;
}

export const PROGRESS_TIMING: ProgressTiming = { firstMs: 3_000, repeatMs: 8_000, maxMs: 30_000, tickMs: 500 };

const STILL = ["Still on it.", "Still working on it.", "Still going, this one is taking a bit.", "Still on it, thanks for waiting."] as const;

/** What to say once a tool has finished, by tool name. A draft always says it is waiting for approval. */
export function toolDoneLine(tool: string, kind: "read" | "draft" | null): string {
  if (kind === "draft") return "Drafted that, it's waiting for your approval.";
  if (/^(calendar|cal)_/.test(tool)) return "Checked your calendar.";
  if (/^(gmail|mail)_/.test(tool)) return "Checked your mail.";
  if (/^whatsapp_/.test(tool)) return "Checked WhatsApp.";
  if (/^(memory|notes)_/.test(tool)) return "Searched your notes.";
  if (/^kaguos_|_debug_task|_milestone_|^add_(comms|pinboard)_note$/.test(tool)) return "Checked Kagu OS.";
  if (/^(list_issues|list_prs|repo_summary)$/.test(tool)) return "Checked GitHub.";
  if (/^web_/.test(tool)) return "Searched the web.";
  if (/^code_task_/.test(tool)) return "Checked on the code task.";
  return "That step is done.";
}

/** What to say when a turn goes to Claude, by the brain's routing reason. */
export function claudeLine(reason: string | undefined): string {
  return reason === "task" ? "That's a bigger job, so I'm handing it to Claude. It can take a few minutes." : "Asking Claude, one moment.";
}

const ENDS_SENTENCE = /[.!?…:;]["')\]]*\s*$/;

/** The progress state of one turn. `say` puts text on the speech stream; `now` is the clock in milliseconds. */
export class TurnProgress {
  readonly #say: (text: string) => void;
  readonly #now: () => number;
  readonly #timing: ProgressTiming;
  #lastSpokeAt: number;
  #lines = 0;
  #pendingTool: string | undefined;
  #endsSentence = true;
  #done = false;

  constructor(say: (text: string) => void, now: () => number, timing: ProgressTiming = PROGRESS_TIMING) {
    this.#say = say;
    this.#now = now;
    this.#timing = timing;
    this.#lastSpokeAt = now();
  }

  /** The turn went to Claude: say so straight away, since Claude is never quick. */
  claude(reason: string | undefined): void {
    this.#speak(claudeLine(reason));
  }

  /** Answer text streamed. It resets the quiet clock and any finished tool no longer needs announcing. */
  answerText(text: string): void {
    if (!text) return;
    this.#lastSpokeAt = this.#now();
    this.#endsSentence = ENDS_SENTENCE.test(text);
    this.#pendingTool = undefined;
  }

  /** A tool finished. Said at once if the turn has already been quiet a while, otherwise kept for the next quiet line. */
  toolDone(tool: string, ok: boolean, kind: "read" | "draft" | null): void {
    if (this.#done || !ok) return;
    const line = toolDoneLine(tool, kind);
    if (this.#now() - this.#lastSpokeAt >= this.#timing.firstMs) this.#speak(line);
    else this.#pendingTool = line;
  }

  /** Called every `tickMs`: speaks a line once the turn has been quiet long enough. */
  tick(): void {
    if (this.#done) return;
    if (this.#now() - this.#lastSpokeAt < this.#gap()) return;
    const still = STILL[Math.max(0, this.#lines - 1) % STILL.length]!;
    this.#speak(this.#pendingTool ? `${this.#pendingTool} ${this.#lines === 0 ? "Still working on it." : still}` : still);
  }

  /** The turn ended or was cut off: say nothing more. */
  finish(): void {
    this.#done = true;
  }

  get linesSpoken(): number {
    return this.#lines;
  }

  #gap(): number {
    const { firstMs, repeatMs, maxMs } = this.#timing;
    if (this.#lines === 0) return firstMs;
    return Math.min(repeatMs * 1.5 ** (this.#lines - 1), maxMs);
  }

  #speak(line: string): void {
    if (this.#done) return;
    // Keep the line out of a half-finished sentence the model was streaming before its tool call.
    this.#say(`${this.#endsSentence ? " " : ". "}${line} `);
    this.#lastSpokeAt = this.#now();
    this.#lines += 1;
    this.#pendingTool = undefined;
    this.#endsSentence = true;
  }
}
