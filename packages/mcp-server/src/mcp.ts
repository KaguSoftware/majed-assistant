/**
 * The gateway, spoken as MCP. One server instance is bound to one turn, so
 * every call it makes carries that turn's caller and ids.
 *
 * It lists and calls tools, nothing else. Approving, editing and cancelling
 * drafts are deliberately not here.
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { ToolCallResult, ToolContext } from "./contract.js";
import type { ToolGateway } from "./gateway.js";

export const MCP_SERVER_NAME = "assistant";

export interface McpServerOptions {
  gateway: ToolGateway;
  /** The turn this server acts for. */
  context: Omit<ToolContext, "signal">;
  /** Most tool calls allowed in this turn. Past it, calls are refused. */
  maxCalls?: number;
}

export function createMcpServer({ gateway, context, maxCalls }: McpServerOptions): Server {
  const server = new Server({ name: MCP_SERVER_NAME, version: "0.1.0" }, { capabilities: { tools: {} } });

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: gateway.describeTools(context.caller).map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: { type: "object" as const, ...tool.inputSchema },
      annotations: { readOnlyHint: tool.kind === "read" },
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const name = request.params.name;
    let result: ToolCallResult;
    if (maxCalls !== undefined && gateway.turnState(context.turnId).calls >= maxCalls) {
      result = {
        ok: false,
        tool: name,
        error: {
          code: "step_cap",
          message: `The limit of ${maxCalls} tool calls for one message is used up. Answer with what you have.`,
        },
      };
    } else {
      result = await gateway.call(name, request.params.arguments ?? {}, { ...context, signal: extra.signal });
    }
    return { content: [{ type: "text" as const, text: gateway.render(result) }], isError: !result.ok };
  });

  return server;
}
