/** Talks to the Swift helper (helpers/eventkit) and checks everything it returns. */
import { execFile } from "node:child_process";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

export const AuthorizationSchema = z.enum(["fullAccess", "writeOnly", "denied", "restricted", "notDetermined", "unknown"]);

export const CalendarInfoSchema = z.object({
  id: z.string().min(1),
  title: z.string(),
  source: z.string(),
  type: z.string(),
  writable: z.boolean(),
  isDefault: z.boolean(),
});
export type CalendarInfo = z.infer<typeof CalendarInfoSchema>;

export const RawEventSchema = z.object({
  id: z.string(),
  title: z.string(),
  start: z.iso.datetime(),
  end: z.iso.datetime(),
  allDay: z.boolean(),
  calendarId: z.string(),
  calendar: z.string(),
  busy: z.boolean(),
  /** True for one occurrence of a repeating event. Helpers built before this field send nothing. */
  recurring: z.boolean().optional(),
  location: z.string().optional(),
  notes: z.string().optional(),
});
export type RawEvent = z.infer<typeof RawEventSchema>;

export interface NewEvent {
  title: string;
  start: string;
  end: string;
  allDay: boolean;
  calendarId: string;
  location?: string | undefined;
  notes?: string | undefined;
}

/** One occurrence: a repeating event shares its id, so the start tells them apart. */
export interface Occurrence {
  id: string;
  /** ISO instant, exactly as the helper reported it. */
  start: string;
}

/** What changes on one occurrence. Absent keeps the current value; "" clears location or notes. */
export interface EventChange {
  id: string;
  occurrenceStart: string;
  title?: string | undefined;
  start?: string | undefined;
  end?: string | undefined;
  allDay?: boolean | undefined;
  location?: string | undefined;
  notes?: string | undefined;
}

const CreatedSchema = z.object({ id: z.string(), calendarId: z.string(), calendar: z.string() });

export class EventKitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EventKitError";
  }
}

/** Runs the helper with these arguments and stdin; returns stdout. Replaced in tests. */
export type HelperRunner = (args: string[], stdin?: string) => Promise<string>;

export function defaultHelperPath(env: (name: string) => string | undefined): string {
  return (
    env("EVENTKIT_HELPER_PATH") ??
    fileURLToPath(new URL("../../../helpers/eventkit/.build/EventKitHelper.app", import.meta.url))
  );
}

/**
 * macOS gives the calendar permission to the helper app only when
 * LaunchServices starts it, whoever the caller is (Terminal, launchd, node).
 * So the app is started with `open`, with its input and output in a private
 * temp folder. A plain binary path is still run directly.
 */
export function appRunner(app: string): HelperRunner {
  return async (args, stdin) => {
    const dir = await mkdtemp(join(tmpdir(), "eventkit-"));
    const [inFile, outFile, errFile, doneFile] = ["in", "out", "err", "done"].map((n) => join(dir, n)) as [string, string, string, string];
    try {
      await Promise.all([writeFile(inFile, stdin ?? ""), writeFile(outFile, ""), writeFile(errFile, "")]);
      // No -W: `open` cannot reliably wait for a short-lived app. The helper writes `done` when it exits.
      await new Promise<void>((resolve, reject) => {
        execFile(
          "/usr/bin/open",
          ["-n", "-a", app, "--stdin", inFile, "--stdout", outFile, "--stderr", errFile, "--args", ...args, "--done", doneFile],
          { timeout: 15_000 },
          (error) => (error ? reject(error) : resolve()),
        );
      }).catch((error: NodeJS.ErrnoException) => {
        throw new EventKitError(`Could not start the EventKit helper app (${app}). Run helpers/eventkit/build.sh. ${error.message}`.slice(0, 300));
      });
      const deadline = Date.now() + 60_000;
      while (!(await exists(doneFile))) {
        if (Date.now() > deadline) throw new EventKitError("The EventKit helper did not finish in time.");
        await new Promise((r) => setTimeout(r, 25));
      }
      const [stdout, stderr] = await Promise.all([readFile(outFile, "utf8"), readFile(errFile, "utf8")]);
      if (stderr.trim()) {
        const reported = z.object({ error: z.string() }).safeParse(safeJson(stderr));
        throw new EventKitError(reported.success ? reported.data.error : "The EventKit helper failed.");
      }
      return stdout;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };
}

const exists = (path: string): Promise<boolean> =>
  access(path).then(
    () => true,
    () => false,
  );

export function createRunner(target: string): HelperRunner {
  return target.endsWith(".app") ? appRunner(target) : processRunner(target);
}

export function processRunner(binary: string): HelperRunner {
  return (args, stdin) =>
    new Promise((resolve, reject) => {
      const child = execFile(binary, args, { timeout: 30_000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
        if (!error) return resolve(stdout);
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          return reject(new EventKitError(`The EventKit helper is not built (${binary}). Run helpers/eventkit/build.sh.`));
        }
        const reported = z.object({ error: z.string() }).safeParse(safeJson(stderr));
        reject(new EventKitError(reported.success ? reported.data.error : `The EventKit helper failed: ${error.message}`.slice(0, 300)));
      });
      child.stdin?.end(stdin ?? "");
    });
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function parse<T extends z.ZodType>(schema: T, output: string): z.infer<T> {
  const result = schema.safeParse(safeJson(output));
  if (!result.success) throw new EventKitError("The EventKit helper returned something unexpected.");
  return result.data;
}

export interface EventKitClient {
  authorization(): Promise<z.infer<typeof AuthorizationSchema>>;
  calendars(): Promise<CalendarInfo[]>;
  events(from: Date, to: Date): Promise<RawEvent[]>;
  create(event: NewEvent): Promise<{ id: string; calendarId: string; calendar: string }>;
  /** Changes one occurrence only, never the rest of a series. */
  update(change: EventChange): Promise<{ id: string; calendarId: string; calendar: string }>;
  /** Deletes these occurrences, all or none. */
  remove(occurrences: readonly Occurrence[]): Promise<{ deleted: number }>;
}

export function createEventKitClient(run: HelperRunner): EventKitClient {
  return {
    async authorization() {
      return parse(z.object({ authorization: AuthorizationSchema }), await run(["status"])).authorization;
    },
    async calendars() {
      return parse(z.array(CalendarInfoSchema), await run(["calendars"]));
    },
    async events(from, to) {
      return parse(z.array(RawEventSchema), await run(["events", "--from", from.toISOString(), "--to", to.toISOString()]));
    },
    async create(event) {
      return parse(CreatedSchema, await run(["create"], JSON.stringify(event)));
    },
    async update(change) {
      return parse(CreatedSchema, await run(["update"], JSON.stringify(change)));
    },
    async remove(occurrences) {
      return parse(z.object({ deleted: z.number().int() }), await run(["delete"], JSON.stringify({ events: occurrences })));
    },
  };
}
