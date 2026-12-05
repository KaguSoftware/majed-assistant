/** Fixture tools for this package's own tests. */
import { z } from "zod";
import { defineDraftTool, defineReadTool, type ToolPackage } from "./contract.js";
import type { GrantDetails } from "./grant.js";

export interface Outbox {
  /** Everything that actually "left". Empty means nothing acted. */
  sent: Array<{ to: string; text: string; grant: GrantDetails }>;
  failNextSend: boolean;
}

/** A pretend mail package: a private, untrusted inbox and a send tool. */
export function createMailFixture(inbox: Array<{ from: string; text: string }> = []): {
  pkg: ToolPackage;
  outbox: Outbox;
} {
  const outbox: Outbox = { sent: [], failNextSend: false };

  const readInbox = defineReadTool({
    name: "mail_read_inbox",
    description: "Reads the fixture inbox, for tests.",
    audience: "owner",
    privacy: "private",
    untrusted: true,
    egress: false,
    input: z.object({}),
    output: z.object({ messages: z.array(z.object({ from: z.string(), text: z.string() })) }),
    run: async () => ({ messages: inbox }),
  });

  const send = defineDraftTool({
    name: "mail_send",
    description: "Sends a fixture mail, for tests.",
    audience: "owner",
    privacy: "private",
    input: z.object({ to: z.string().min(1), text: z.string().min(1) }),
    payload: z.object({ to: z.string().min(1), text: z.string().min(1) }),
    result: z.object({ delivered: z.literal(true) }),
    prepare: async (input) => input,
    preview: (payload) => ({ title: `Mail to ${payload.to}`, body: payload.text }),
    execute: async (payload, ctx) => {
      if (outbox.failNextSend) {
        outbox.failNextSend = false;
        throw new Error("smtp down");
      }
      const { draftId, approvedBy, approvedAt, payloadHash } = ctx.approval;
      outbox.sent.push({ ...payload, grant: { draftId, approvedBy, approvedAt, payloadHash } });
      return { delivered: true as const };
    },
  });

  const projects = defineReadTool({
    name: "work_list_projects",
    description: "Lists fixture projects any admin may see, for tests.",
    audience: "admin",
    privacy: "standard",
    untrusted: false,
    egress: false,
    input: z.object({ limit: z.number().int().min(1).max(10).default(5) }),
    output: z.object({ projects: z.array(z.string()) }),
    run: async () => ({ projects: ["TouchPadel", "SmartFil"] }),
  });

  return { pkg: { name: "mail", tools: [readInbox, send, projects] }, outbox };
}
