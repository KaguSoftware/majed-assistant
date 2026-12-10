/**
 * A whole send world for tests: the fixture database, the fake screen, a
 * gateway on the same fixed clock, and the grants the gateway handed to
 * `execute`, so a test can try to use one again.
 */
import { InMemoryDraftStore, ToolGateway, type Draft, type DraftTool, type ExecuteContext, type ToolPackage } from "@assistant/mcp-server";
import { fakeContext, fakeHost, OWNER } from "@assistant/mcp-server/testing";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWhatsAppPackage } from "../index.js";
import { openWhatsAppReader } from "../reader.js";
import type { SendTiming } from "../send.js";
import { createSendSteps, type PortOwner } from "../send-steps.js";
import { recordingLog } from "./fakes.js";
import { fakeWhatsAppUi, type FakeUiOptions } from "./fake-ui.js";
import { createFixtureDb, PARSA } from "./fixture-db.js";

export { LEYLA, PARSA } from "./fixture-db.js";
export { untouched, type FakeUi } from "./fake-ui.js";
export { claimDraft } from "../send.js";

export const START = new Date("2026-12-05T09:00:00.000Z");

export interface SendWorldOptions {
  ui?: FakeUiOptions;
  /** No UI layer at all, as in a package made without the real one. */
  noUi?: boolean;
  /** The chat the confirming row is written to when send is pressed. Default: Parsa. */
  confirmChat?: string;
  /** What send writes into the fixture database when pressed. By default: my message, the pressed text, now. */
  confirm?: "row" | "none" | "other-text" | "old-row" | "other-chat";
  timing?: Partial<SendTiming>;
  /** WHATSAPP_SEND_ENABLED=on. On unless set to false. */
  enabled?: boolean;
  /** More settings, read by name. */
  env?: Record<string, string>;
  /** The gateway's execute only records the grant and fails, so a test can call the real execute itself. */
  holdExecute?: boolean;
  /** Who holds the helper's port when this package does not, for the doctor's port line. */
  portOwner?: () => Promise<PortOwner | undefined>;
  /** "doctor": a copy that may never take the helper's port, as in `pnpm run doctor`. Default "brain". */
  role?: "brain" | "doctor";
}

export function sendWorld(options: SendWorldOptions = {}) {
  const fixture = createFixtureDb();
  const dataDir = mkdtempSync(join(tmpdir(), "wa-send-"));
  let clock = START;
  const now = () => clock;
  const log = recordingLog();
  const fetched: string[] = [];
  const envVars: Record<string, string> = { ...(options.enabled === false ? {} : { WHATSAPP_SEND_ENABLED: "on" }), ...options.env };
  const host = fakeHost({
    dataDir,
    log,
    now,
    envVars,
    fetch: (async (u: string | URL | Request) => {
      fetched.push(String(u));
      throw new Error("no network in tests");
    }) as typeof fetch,
  });
  const confirm = options.confirm ?? "row";
  // The real send-step endpoint, on a free port, so the fake helper fetches what it acts on exactly as the real one does.
  const steps = createSendSteps({
    port: 0,
    now,
    log,
    enabled: () => envVars["WHATSAPP_SEND_ENABLED"] === "on",
    mayListen: (options.role ?? "brain") === "brain",
  });
  let readerBroken = false;
  const ui = fakeWhatsAppUi({
    now: () => clock.getTime(),
    stepUrl: () => `http://127.0.0.1:${steps.port}/step`,
    onPress: ({ text }) => {
      if (confirm === "none") return;
      const at = confirm === "old-row" ? new Date(clock.getTime() - 60_000).toISOString() : clock.toISOString();
      const chat = confirm === "other-chat" ? "905551110002@s.whatsapp.net" : (options.confirmChat ?? PARSA);
      fixture.addMessage({ chat, text: confirm === "other-text" ? `${text}!` : text, at, fromMe: true });
    },
    ...options.ui,
  });
  const sleeps: number[] = [];
  const pkg = createWhatsAppPackage(host, {
    openReader: () => {
      if (readerBroken) throw new Error("database locked");
      return openWhatsAppReader(fixture.path);
    },
    push: undefined,
    ui: options.noUi ? undefined : ui,
    steps,
    sendPortOwner: options.portOwner ?? (async () => undefined),
    // Waiting moves the fixed clock on, as real waiting would.
    sleep: async (ms) => {
      sleeps.push(ms);
      clock = new Date(clock.getTime() + ms);
    },
    sendTiming: { screenWaitMs: 1_000, confirmWaitMs: 1_000, pollMs: 500, ...options.timing },
  });
  const found = pkg.tools.find((t): t is DraftTool => t.name === "whatsapp_draft_send" && t.kind === "draft");
  // With sending off the package has no send tool; tests that need one turn it on.
  const sendTool = found ?? (undefined as unknown as DraftTool);
  const grants: ExecuteContext[] = [];
  const watched: ToolPackage = {
    ...pkg,
    tools: pkg.tools.map((t) =>
      t === found
        ? {
            ...found,
            execute: async (payload: unknown, ctx: ExecuteContext) => {
              grants.push(ctx);
              if (options.holdExecute) throw new Error("held by the test");
              return found.execute(payload, ctx);
            },
          }
        : t,
    ),
  };
  const store = new InMemoryDraftStore();
  const gateway = new ToolGateway({ packages: [watched], store, now });

  async function draft(input: unknown = { chat: "Parsa", text: "On my way" }, ctx = fakeContext()): Promise<Draft> {
    const result = await gateway.call("whatsapp_draft_send", input, ctx);
    if (!result.ok || result.kind !== "draft") throw new Error(`expected a draft, got ${JSON.stringify(result)}`);
    return result.draft;
  }
  const approve = (d: Draft) => gateway.approve(d.id, OWNER, d.payloadHash);

  return {
    fixture,
    dataDir,
    host,
    envVars,
    log,
    fetched,
    ui,
    sleeps,
    pkg,
    sendTool,
    grants,
    store,
    gateway,
    draft,
    approve,
    setClock: (d: Date) => void (clock = d),
    steps,
    /** From now on, WhatsApp's database cannot be opened. */
    breakReader: () => void (readerBroken = true),
    close: () => {
      fixture.close();
      void steps.close();
    },
  };
}
