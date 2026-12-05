/** Talks to the Swift helper (helpers/eventkit) and checks everything it returns. */
import { execFile } from "node:child_process";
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
    fileURLToPath(new URL("../../../helpers/eventkit/.build/release/eventkit-helper", import.meta.url))
  );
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
  };
}
