/**
 * Where the WhatsApp send helper gets what it acts on. The helper is started
 * with only a draft id and a one-time code; it asks this endpoint, on
 * 127.0.0.1 at a fixed port, for that step's input (the number and text, or
 * the checked header, the text and the deadline), and posts its result back.
 * The endpoint answers only:
 *   - for a draft whose send is running right now (send.ts opens a session after
 *     the grant is verified and the draft id is claimed, and ends it afterwards),
 *   - while sending is on (WHATSAPP_SEND_ENABLED=on); with it off, the brain still
 *     holds the port but refuses every step,
 *   - for a code minted for that send and that step (32 random bytes, kept in
 *     memory only, compared in constant time), once to begin and once to report;
 *     the report must carry a second key that only the begin answer held, so
 *     someone who read the code cannot report for the helper,
 *   - before the 30-second press deadline (a report is accepted a little after),
 *   - from a loopback address, and never from a web page (no Origin header).
 * Every other request gets the same refusal, so a wrong or used code never
 * shows whether a send is running. Refusals are logged with a reason word only.
 *
 * It is its own small server, not a brain route: brain routes take the owner's
 * sign-in and sit on the port the tunnel forwards, and this must take neither.
 * The helper also checks that whoever listens on the port is the brain started
 * by launchd before it acts (helpers/whatsapp-send).
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { Logger } from "@assistant/mcp-server";
import { z } from "zod";
import type { PaneHeader } from "./ui.js";

/** The helper asks this port, compiled into it, never one its caller names. */
export const SEND_STEP_PORT = 8790;
export type StepName = "read-screen" | "open-chat" | "press-send";
/** How long after the deadline a step may still report what it did. */
const REPORT_GRACE_MS = 20_000;
const MAX_BODY = 200_000;

/** Who holds the helper's port, when this package does not: the pid, and whether it is the brain under launchd. */
export interface PortOwner {
  pid: number;
  brain: boolean;
}

export interface SendInputs {
  /** A person's number, or "" for a group. */
  phone: string;
  text: string;
  /** A group's exact name, opened through WhatsApp's search (WHATSAPP_SEND_GROUPS=on). Absent for a person. */
  group?: string;
  /** Epoch ms: no step begins after this. */
  pressBy: number;
}

export interface SendSession {
  /** A fresh one-time code for one helper run of this step. */
  issue(step: StepName): string;
  /** The header the screen check accepted, which the press step must still see. */
  setHeader(header: PaneHeader): void;
  /** What the helper reported for that code, once. */
  take(code: string): unknown;
  end(): void;
}

export interface SendSteps {
  /** Starts serving on 127.0.0.1. False when the port is taken, or when this copy may not listen (pnpm run doctor). */
  listen(): Promise<boolean>;
  readonly listening: boolean;
  /** Only the brain's own copy may take the port; any other copy (pnpm run doctor) only reports who holds it. */
  readonly mayListen: boolean;
  readonly port: number | undefined;
  open(draftId: string, inputs: SendInputs): SendSession;
  /** One request, as the server sees it. Exposed for tests. */
  handle(body: unknown, remoteAddress: string | undefined, origin: string | undefined): { status: number; body: unknown };
  close(): Promise<void>;
}

const RequestSchema = z.object({
  draftId: z.string().min(1).max(100),
  code: z.string().regex(/^[0-9a-f]{64}$/),
  step: z.enum(["read-screen", "open-chat", "press-send"]),
  phase: z.enum(["begin", "result"]),
  reportKey: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  result: z.unknown().optional(),
});

interface Ticket {
  code: Buffer;
  step: StepName;
  begun: boolean;
  /** Handed out with the begin answer; the report must carry it. */
  reportKey?: Buffer;
  reported: boolean;
  result?: unknown;
}

interface Session {
  inputs: SendInputs;
  header?: PaneHeader;
  tickets: Ticket[];
}

const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
/** Compared against when no send is running, so that path does the same work. */
const DECOY: Session = { inputs: { phone: "", text: "", pressBy: 0 }, tickets: [{ code: randomBytes(32), step: "read-screen", begun: true, reported: true }] };
const REFUSED = { status: 403, body: { error: "refused" } } as const;

export function createSendSteps(options: { port?: number; now: () => Date; log: Logger; enabled?: () => boolean; mayListen?: boolean }): SendSteps {
  const mayListen = options.mayListen ?? true;
  const sessions = new Map<string, Session>();
  let server: Server | undefined;
  let boundPort: number | undefined;

  const refuse = (reason: string) => {
    options.log.warn("whatsapp send step refused", { reason });
    return REFUSED;
  };

  /** The ticket for this code, compared in constant time against every code of this send. */
  function find(session: Session, code: string): Ticket | undefined {
    const given = Buffer.from(code, "hex");
    let found: Ticket | undefined;
    for (const ticket of session.tickets) {
      if (given.length === ticket.code.length && timingSafeEqual(given, ticket.code)) found = ticket;
    }
    return found;
  }

  function handle(body: unknown, remoteAddress: string | undefined, origin: string | undefined) {
    if (!remoteAddress || !LOOPBACK.has(remoteAddress)) return refuse("not loopback");
    if (origin !== undefined) return refuse("web page");
    if (options.enabled && !options.enabled()) return refuse("sending is off");
    const request = RequestSchema.safeParse(body);
    if (!request.success) return refuse("malformed");
    const { draftId, code, step, phase } = request.data;
    const session = sessions.get(draftId);
    // Refused the same way whether or not a send is running, after the same kind of compare.
    const ticket = session ? find(session, code) : (find(DECOY, code), undefined);
    if (!session || !ticket) return refuse("no such send or code");
    if (ticket.step !== step) return refuse("wrong step");
    const now = options.now().getTime();
    if (phase === "begin") {
      if (ticket.begun) return refuse("used");
      if (now > session.inputs.pressBy) return refuse("too late");
      if (step === "press-send" && !session.header) return refuse("no checked header");
      ticket.begun = true;
      ticket.reportKey = randomBytes(32);
      const reportKey = ticket.reportKey.toString("hex");
      const { phone, text, pressBy, group } = session.inputs;
      if (step === "open-chat") return { status: 200, body: { input: group ? { phone, text, group } : { phone, text }, reportKey } };
      if (step === "press-send") return { status: 200, body: { input: { text, header: session.header, pressBy }, reportKey } };
      return { status: 200, body: { input: {}, reportKey } };
    }
    if (!ticket.begun || ticket.reported || !ticket.reportKey) return refuse("report out of turn");
    const key = Buffer.from(request.data.reportKey ?? "", "hex");
    if (key.length !== ticket.reportKey.length || !timingSafeEqual(key, ticket.reportKey)) return refuse("report without its key");
    if (now > session.inputs.pressBy + REPORT_GRACE_MS) return refuse("too late");
    ticket.reported = true;
    ticket.result = request.data.result;
    return { status: 200, body: { ok: true } };
  }

  return {
    get listening() {
      return server?.listening === true;
    },
    get port() {
      return boundPort;
    },
    mayListen,
    listen() {
      if (!mayListen) return Promise.resolve(false);
      if (server?.listening) return Promise.resolve(true);
      return new Promise<boolean>((resolve) => {
        const s = createServer((req, res) => {
          const answer = (out: { status: number; body: unknown }) => {
            res.writeHead(out.status, { "content-type": "application/json" });
            res.end(JSON.stringify(out.body));
          };
          if (req.method !== "POST" || req.url !== "/step") return answer(refuse("wrong path"));
          let size = 0;
          const chunks: Buffer[] = [];
          req.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size > MAX_BODY) req.destroy();
            else chunks.push(chunk);
          });
          req.on("end", () => {
            let body: unknown;
            try {
              body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            } catch {
              body = undefined;
            }
            const origin = req.headers.origin;
            answer(handle(body, req.socket.remoteAddress, typeof origin === "string" ? origin : undefined));
          });
        });
        s.once("error", () => resolve(false));
        s.listen(options.port ?? SEND_STEP_PORT, "127.0.0.1", () => {
          server = s;
          const address = s.address();
          boundPort = typeof address === "object" && address ? address.port : undefined;
          // Never keeps a process (pnpm run doctor, a test) alive on its own.
          s.unref();
          resolve(true);
        });
      });
    },
    open(draftId, inputs) {
      const session: Session = { inputs: { ...inputs }, tickets: [] };
      sessions.set(draftId, session);
      return {
        issue(step) {
          const code = randomBytes(32);
          session.tickets.push({ code, step, begun: false, reported: false });
          return code.toString("hex");
        },
        setHeader(header) {
          session.header = { windowTitle: header.windowTitle, paneHeadings: [...header.paneHeadings] };
        },
        take(code) {
          const ticket = find(session, code);
          if (!ticket || !ticket.reported || ticket.result === undefined) return undefined;
          const result = ticket.result;
          ticket.result = undefined;
          return result;
        },
        end() {
          if (sessions.get(draftId) === session) sessions.delete(draftId);
          session.tickets = [];
        },
      };
    },
    handle,
    async close() {
      sessions.clear();
      const s = server;
      server = undefined;
      if (s) await new Promise<void>((resolve) => s.close(() => resolve()));
    },
  };
}
