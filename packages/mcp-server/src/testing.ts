/**
 * Test helpers for every lane: fakes for the host, and the contract test
 * each tool package has to pass.
 *
 *   import { describeToolContract, fakeHost } from "@assistant/mcp-server/testing";
 *   describeToolContract(() => createToolPackage(fakeHost()), {
 *     samples: { gmail_search: { query: "invoice" } },
 *   });
 */
import { describe, expect, it } from "vitest";
import type { Caller, HostServices, Logger, ToolContext, ToolPackage } from "./contract.js";
import { DraftSchema } from "./contract.js";
import { InMemoryDraftStore } from "./draft-store.js";
import { checkToolDefinition, ToolGateway } from "./gateway.js";

export const OWNER: Caller = { userId: "owner-user", role: "owner" };
export const OTHER_ADMIN: Caller = { userId: "other-admin", role: "admin" };

export function fakeContext(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    caller: OWNER,
    conversationId: "conversation-1",
    turnId: "turn-1",
    model: "qwen",
    signal: new AbortController().signal,
    ...overrides,
  };
}

export const silentLog: Logger = { debug() {}, info() {}, warn() {}, error() {} };

/** A host with no network, an in-memory Keychain and a fixed clock. */
export function fakeHost(overrides: Partial<HostServices> & { envVars?: Record<string, string> } = {}): HostServices {
  const secrets = new Map<string, string>();
  const { envVars = {}, ...rest } = overrides;
  return {
    env: (name) => envVars[name],
    secrets: {
      get: async (name) => secrets.get(name),
      set: async (name, value) => void secrets.set(name, value),
      delete: async (name) => void secrets.delete(name),
    },
    dataDir: "/tmp/assistant-test-data",
    fetch: async () => {
      throw new Error("fakeHost: no network in unit tests; pass your own fetch fake");
    },
    log: silentLog,
    kaguos: { accessToken: async () => "fake-kaguos-access-token" },
    now: () => new Date("2026-12-05T09:00:00.000Z"),
    ...rest,
  };
}

export interface ContractTestOptions {
  /**
   * A valid input for each tool, by tool name. Every tool needs one, so the
   * test can call it against your fakes.
   */
  samples: Record<string, unknown>;
}

/**
 * The contract test. Checks every tool in the package: its definition is
 * valid, a sample call passes its zod schemas, and write tools only return
 * drafts.
 */
export function describeToolContract(
  makePackage: () => ToolPackage | Promise<ToolPackage>,
  options: ContractTestOptions,
): void {
  describe("tool contract", () => {
    it("package: has a name and only valid tool definitions", async () => {
      const pkg = await makePackage();
      expect(pkg.name).toMatch(/^[a-z][a-z0-9-]*$/);
      for (const tool of pkg.tools) {
        expect(checkToolDefinition(tool), `${String(tool.name)} breaks the contract`).toEqual([]);
      }
      // The gateway applies the same checks plus unique names.
      expect(() => new ToolGateway({ packages: [pkg], store: new InMemoryDraftStore() })).not.toThrow();
    });

    it("package: every tool has a sample input in the contract test", async () => {
      const pkg = await makePackage();
      const missing = pkg.tools.map((t) => t.name).filter((name) => !(name in options.samples));
      expect(missing, "add these tools to samples").toEqual([]);
    });

    it("read tools: a sample call returns output that passes the tool's schema", async () => {
      const pkg = await makePackage();
      const gateway = new ToolGateway({ packages: [pkg], store: new InMemoryDraftStore() });
      for (const tool of pkg.tools.filter((t) => t.kind === "read")) {
        const result = await gateway.call(tool.name, options.samples[tool.name], fakeContext());
        expect(result, `${tool.name} failed its sample call`).toMatchObject({ ok: true, kind: "read" });
      }
    });

    it("write tools: a sample call only returns a pending draft and never executes", async () => {
      const pkg = await makePackage();
      const executed: string[] = [];
      const guarded: ToolPackage = {
        ...pkg,
        tools: pkg.tools.map((tool) =>
          tool.kind === "draft"
            ? {
                ...tool,
                execute: async () => {
                  executed.push(tool.name);
                  throw new Error("execute must not run without approval");
                },
              }
            : tool,
        ),
      };
      const store = new InMemoryDraftStore();
      const gateway = new ToolGateway({ packages: [guarded], store });
      for (const tool of guarded.tools.filter((t) => t.kind === "draft")) {
        const result = await gateway.call(tool.name, options.samples[tool.name], fakeContext());
        expect(result, `${tool.name} failed its sample call`).toMatchObject({ ok: true, kind: "draft" });
        if (result.ok && result.kind === "draft") {
          expect(DraftSchema.safeParse(result.draft).success, `${tool.name} draft is not a valid Draft`).toBe(true);
          expect(result.draft.status).toBe("pending");
        }
      }
      expect(executed, "these tools acted without approval").toEqual([]);
    });

    it("every tool: rejects input that does not match its schema", async () => {
      const pkg = await makePackage();
      const gateway = new ToolGateway({ packages: [pkg], store: new InMemoryDraftStore() });
      for (const tool of pkg.tools) {
        const result = await gateway.call(tool.name, "not an object", fakeContext());
        expect(result, `${tool.name} accepted a string as input`).toMatchObject({
          ok: false,
          error: { code: "invalid_input" },
        });
      }
    });
  });
}
