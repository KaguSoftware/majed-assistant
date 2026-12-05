# MCP server and the tool contract

One local MCP server holds every tool. Read tools run freely; write tools return a draft that runs only after Majed approves it. The Qwen loop and Claude Code both go through it, so they share the same tools and the same approval gate.

**Wave:** 0 · **Status:** contract locked at version 1 on 2026-12-05.

Changing anything in `src/contract.ts` needs Majed's OK, because every lane builds on it.

## The rules, and where they are enforced

| Rule | Enforced in |
| --- | --- |
| A tool is `read` or `draft`. Nothing else registers. | `checkToolDefinition`, run when the gateway starts |
| A draft tool only produces a pending draft. `execute` is not reachable from a tool call. | `ToolGateway.call` |
| Only `ToolGateway.approve` runs `execute`, once, for the owner, with the payload that was shown. | `ToolGateway.approve`, `ApprovalGrant` |
| Approval is not a tool. No model can list or call it. | `createMcpServer` exposes list and call only |
| Text from outside is wrapped and labelled before a model sees it. | `ToolGateway.render`, `wrapUntrusted` |
| Keys, passwords and tokens are stripped before a model sees them. | `ToolGateway.render`, `redactSecrets` |
| Private tools are for the owner only. | `checkToolDefinition`, `ToolGateway.call` |
| Egress tools are refused once the conversation has read private messages. | `ToolGateway.call` |
| Inputs and outputs pass their zod schemas. | `ToolGateway.call` |

## Adding tools in a lane

Your package already exists and the brain already loads it. Edit `packages/<your-package>/src/index.ts` only.

```ts
import { defineDraftTool, defineReadTool, type ToolPackageFactory } from "@assistant/mcp-server";
import { z } from "zod";

export const createToolPackage: ToolPackageFactory = (host) => {
  const search = defineReadTool({
    name: "gmail_search",                 // snake_case, package prefix first
    description: "Searches Majed's mail and returns matching threads.",
    audience: "owner",                    // "owner": Majed only. "admin": any Kagu OS admin.
    privacy: "private",                   // "private": mail, WhatsApp, Teams text. Stays in local SQLite.
    untrusted: true,                      // true when the output has text written by other people
    egress: false,                        // true when it sends model-chosen text outside your own accounts
    input: z.object({ query: z.string().min(1) }),
    output: z.object({ threads: z.array(z.object({ id: z.string(), subject: z.string() })) }),
    run: async (input, ctx) => ({ threads: [] }),
  });

  const reply = defineDraftTool({
    name: "gmail_draft_reply",
    description: "Drafts a reply to a mail thread.",
    audience: "owner",
    privacy: "private",
    input: z.object({ threadId: z.string(), body: z.string().min(1) }),
    payload: z.object({ threadId: z.string(), to: z.string(), body: z.string() }),  // exactly what will be sent
    result: z.object({ messageId: z.string() }),
    prepare: async (input, ctx) => ({ threadId: input.threadId, to: "…", body: input.body }),  // must not act
    preview: (payload) => ({ title: `Reply to ${payload.to}`, body: payload.body }),          // the approval card
    execute: async (payload, ctx) => ({ messageId: "…" }),  // runs only after approval
  });

  return {
    name: "gmail",
    tools: [search, reply],
    doctor: [{ name: "token", run: async () => ({ status: "ok", detail: "Gmail token valid" }) }],
  };
};
```

`host` gives you `env(name)`, `secrets` (the macOS Keychain), `dataDir`, `fetch`, `log`, `now()` and `kaguos.accessToken()`. Use `host.kaguos` for anything on Kagu OS: it is Majed's own session, and it is shared because Supabase refresh tokens are single-use.

Things to get right:

- `egress: true` for any read tool that sends text the model chose to somewhere outside your own accounts: a URL, a search engine, a third-party API. `web_search` and `web_fetch` are egress; Gmail, Calendar, Kagu OS and GitHub are not. The gateway refuses egress tools in a conversation that has read private messages, so a tricked model cannot put an email into a URL. When unsure, choose `true`.
- `prepare` and `run` must not change anything outside the process. Only `execute` acts.
- `payload` is what Majed sees, can edit and approves. Put everything `execute` needs in it, and nothing it doesn't.
- `preview` is called again after an edit, so it must work from the payload alone.
- A failed `execute` is final. Throw with a short, plain message; it is shown to Majed.
- Never log message text through `host.log`.

## The contract test

Every package has `src/contract.test.ts`. Add a sample input for each tool; build the package with fakes for your live services.

```ts
import { describeToolContract, fakeHost } from "@assistant/mcp-server/testing";
import { createToolPackage } from "./index.js";

describeToolContract(() => createToolPackage(fakeHost({ fetch: myGmailFake })), {
  samples: { gmail_search: { query: "invoice" }, gmail_draft_reply: { threadId: "t1", body: "ok" } },
});
```

It checks that every definition is valid, that a sample call passes the zod schemas, that write tools return a pending draft and never execute, and that bad input is refused. A tool without a sample fails the test.

## Draft lifecycle

```
pending ──approve──▶ approved ──▶ executed
   │                     └──────▶ failed
   ├──cancel──▶ cancelled
   └──7 days──▶ expired
```

Every state except `pending` is final. Approval must quote the draft's `payloadHash`, so what runs is what was on screen; an edit changes the hash. Drafts are stored in the local SQLite file, because they can quote private messages.

## Files

- `src/contract.ts`: the contract: tool kinds, `Draft`, `ToolCallResult`, `ToolPackage`, `HostServices`
- `src/gateway.ts`: `ToolGateway`: call, render, approve, edit, cancel
- `src/mcp.ts`: the gateway as an MCP server
- `src/untrusted.ts`, `src/redact.ts`: wrapping outside text, stripping secrets
- `src/dummy.ts`: the two dummy tools, as a working example
- `src/testing.ts`: `describeToolContract`, `fakeHost`, `fakeContext`
