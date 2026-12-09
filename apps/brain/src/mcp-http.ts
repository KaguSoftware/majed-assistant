/**
 * The MCP endpoint Claude Code connects to. It listens on its own loopback
 * port, which the tunnel never maps, and only accepts a token that the brain
 * minted for one run and revokes when that run ends.
 */
import { randomBytes } from "node:crypto";
import { createMcpServer, type ToolContext, type ToolGateway } from "@assistant/mcp-server";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { Hono } from "hono";
import { bearerToken } from "./auth.js";

type RunContext = Omit<ToolContext, "signal">;

export class McpRuns {
  private readonly runs = new Map<string, { context: RunContext; maxCalls: number }>();

  /** Opens the MCP server to one Claude run. Call `close` when the run ends. */
  open(context: RunContext, maxCalls: number): { token: string; close: () => void } {
    const token = randomBytes(32).toString("base64url");
    this.runs.set(token, { context, maxCalls });
    return { token, close: () => void this.runs.delete(token) };
  }

  get(token: string | undefined): { context: RunContext; maxCalls: number } | undefined {
    return token ? this.runs.get(token) : undefined;
  }
}

export function createMcpApp(gateway: ToolGateway, runs: McpRuns): Hono {
  const app = new Hono();

  // Asked by egress-hook.mjs before Claude uses a built-in tool that sends text out (WebSearch).
  // The same rule as egress tools behind the gateway: never in a turn that has read private messages.
  app.post("/egress", async (c) => {
    const run = runs.get(bearerToken(c.req.header("authorization")));
    if (!run) return c.json({ allowed: false, reason: "Blocked: no active run for this token." }, 401);
    const state = gateway.turnState(run.context.turnId);
    if (state.privateRead) {
      return c.json({
        allowed: false,
        reason:
          "Blocked: this conversation has read private messages, so web search is turned off here. " +
          "Tell Majed to ask again in a new conversation.",
      });
    }
    // A built-in tool call is a tool call: it counts against the same per-message cap as MCP tools.
    if (state.calls >= run.maxCalls) {
      return c.json({ allowed: false, reason: `Blocked: the limit of ${run.maxCalls} tool calls for one message is used up. Answer with what you have.` });
    }
    state.calls += 1;
    // What it brings back is outside text: drafts made after it name the web on their approval card.
    state.untrustedSources.add("web");
    return c.json({ allowed: true });
  });

  app.all("/mcp", async (c) => {
    const run = runs.get(bearerToken(c.req.header("authorization")));
    if (!run) return c.json({ error: { code: "unauthorized", message: "No active run for this token." } }, 401);
    // Stateless: a fresh server per request, bound to the run's turn.
    const server = createMcpServer({ gateway, context: run.context, maxCalls: run.maxCalls });
    const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
    await server.connect(transport);
    return transport.handleRequest(c.req.raw);
  });
  return app;
}
