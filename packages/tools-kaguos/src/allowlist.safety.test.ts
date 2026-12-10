import { InMemoryDraftStore, ToolGateway, type ToolPackage } from "@assistant/mcp-server";
import { fakeContext, OWNER } from "@assistant/mcp-server/testing";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { OFF_LIMITS_TABLES, OffLimitsError, READ_COLUMNS, WRITE_COLUMNS } from "./allowlist.js";
import { KaguosClient } from "./client.js";
import { createToolPackage } from "./index.js";
import { ANON_KEY, FakeKaguos, MAJED_TOKEN, makeJwt, SUPABASE_URL } from "./testing/fake-kaguos.js";
import { kaguosFixture, SAMPLES } from "./testing/fixtures.js";

const PAYMENT_TABLES = ["project_payment_plans", "project_payment_installments", "project_invoices"];

function clientFor(fake: FakeKaguos, overrides: { anonKey?: string; token?: string } = {}): KaguosClient {
  return new KaguosClient({
    url: SUPABASE_URL,
    anonKey: overrides.anonKey ?? ANON_KEY,
    accessToken: async () => overrides.token ?? MAJED_TOKEN,
    fetch: fake.fetch,
  });
}

/** Every read tool once, then every draft approved: everything the package can do. */
async function exerciseEverything(pkg: ToolPackage): Promise<void> {
  const gateway = new ToolGateway({ packages: [pkg], store: new InMemoryDraftStore() });
  for (const tool of pkg.tools) {
    const result = await gateway.call(tool.name, SAMPLES[tool.name], fakeContext());
    expect(result.ok, `${tool.name}: ${JSON.stringify(result)}`).toBe(true);
    if (result.ok && result.kind === "draft") {
      const done = await gateway.approve(result.draft.id, OWNER, result.draft.payloadHash);
      expect(done.status, `${tool.name}: ${done.error ?? ""}`).toBe("executed");
    }
  }
}

describe("safety: off-limits Kagu OS tables are refused", () => {
  it("kaguos allowlist: no off-limits table is on the read or the write allowlist", () => {
    for (const table of OFF_LIMITS_TABLES) {
      expect(Object.keys(READ_COLUMNS)).not.toContain(table);
      expect(Object.keys(WRITE_COLUMNS)).not.toContain(table);
    }
  });

  it("kaguos allowlist: profiles gives only a teammate's id, name and kind, and can never be written", async () => {
    expect(READ_COLUMNS.profiles).toEqual(["id", "full_name", "kind"]);
    expect(Object.keys(WRITE_COLUMNS)).not.toContain("profiles");
    const fake = kaguosFixture();
    const client = clientFor(fake);
    for (const column of ["email", "is_admin", "phone", "avatar_url", "*"]) {
      await expect(client.select("profiles", z.object({ [column]: z.unknown() }))).rejects.toThrow(OffLimitsError);
    }
    await expect(client.insert("profiles" as never, { full_name: "x" })).rejects.toThrow(OffLimitsError);
    await expect(client.update("profiles" as never, "a0000000-0000-4000-8000-000000000002", { is_admin: true })).rejects.toThrow(
      OffLimitsError,
    );
    expect(fake.requests).toEqual([]);
  });

  it("kaguos allowlist: payment plans, instalments and invoices are readable but never writable", () => {
    for (const table of PAYMENT_TABLES) {
      expect(Object.keys(READ_COLUMNS)).toContain(table);
      expect(Object.keys(WRITE_COLUMNS)).not.toContain(table);
    }
  });

  it.each(OFF_LIMITS_TABLES)("kaguos client: refuses to read %s before sending anything", async (table) => {
    const fake = kaguosFixture();
    const client = clientFor(fake);
    await expect(client.select(table as never, z.object({ id: z.string() }))).rejects.toThrow(OffLimitsError);
    expect(fake.requests).toEqual([]);
  });

  it.each([...OFF_LIMITS_TABLES, ...PAYMENT_TABLES, "projects", "clients"])(
    "kaguos client: refuses to insert into or update %s before sending anything",
    async (table) => {
      const fake = kaguosFixture();
      const client = clientFor(fake);
      await expect(client.insert(table as never, { title: "x" })).rejects.toThrow(OffLimitsError);
      await expect(
        client.update(table as never, "a0000000-0000-4000-8000-000000000002", { status: "paid" }),
      ).rejects.toThrow(OffLimitsError);
      expect(fake.requests).toEqual([]);
    },
  );

  it("kaguos client: refuses a column that is not on the allowlist, including embedded tables", async () => {
    const fake = kaguosFixture();
    const client = clientFor(fake);
    await expect(client.select("projects", z.object({ notes: z.string() }))).rejects.toThrow(OffLimitsError);
    await expect(client.select("projects", z.object({ "project_secrets(*)": z.unknown() }))).rejects.toThrow(OffLimitsError);
    await expect(client.select("projects", z.object({ "*": z.unknown() }))).rejects.toThrow(OffLimitsError);
    expect(fake.requests).toEqual([]);
  });

  it("kaguos client: refuses filters and ordering on columns outside the allowlist", async () => {
    const fake = kaguosFixture();
    const client = clientFor(fake);
    const id = z.object({ id: z.string() });
    await expect(client.select("projects", id, { filters: [{ column: "or", op: "eq", value: "x" }] })).rejects.toThrow(
      OffLimitsError,
    );
    await expect(client.select("projects", id, { order: [{ column: "notes" }] })).rejects.toThrow(OffLimitsError);
    expect(fake.requests).toEqual([]);
  });

  it("kaguos client: refuses to set a column a write is not allowed to set", async () => {
    const fake = kaguosFixture();
    const client = clientFor(fake);
    await expect(client.insert("debug_tasks", { title: "x", state: "done" })).rejects.toThrow(OffLimitsError);
    await expect(
      client.update("debug_tasks", "d0000000-0000-4000-8000-000000000001", { archived_at: "2026-12-05" }),
    ).rejects.toThrow(OffLimitsError);
    await expect(client.insert("project_milestones", { title: "x" })).rejects.toThrow(OffLimitsError);
    expect(fake.requests).toEqual([]);
  });

  it("kaguos client: an update must name one row by id", async () => {
    const fake = kaguosFixture();
    await expect(clientFor(fake).update("debug_tasks", "*", { state: "done" })).rejects.toThrow("needs the row's id");
    expect(fake.requests).toEqual([]);
  });

  it("kaguos client: has no delete at all", () => {
    const methods = Object.getOwnPropertyNames(KaguosClient.prototype);
    expect(methods.filter((m) => /delete|remove|destroy|rpc/i.test(m))).toEqual([]);
  });

  it("kaguos package: no tool exists for payments, invoices, contracts, secrets, people or deleting", () => {
    const pkg = createToolPackage(kaguosFixture().host()) as ToolPackage;
    const names = pkg.tools.map((t) => t.name);
    expect(names.filter((n) => /payment|instal|invoice|contract|secret|transaction|profile|member|delete|remove/.test(n))).toEqual(
      [],
    );
  });

  it("kaguos tools: running every tool and approving every draft never touches an off-limits table or deletes", async () => {
    const fake = kaguosFixture();
    await exerciseEverything(createToolPackage(fake.host()) as ToolPackage);
    for (const table of OFF_LIMITS_TABLES) expect(fake.tablesTouched).not.toContain(table);
    for (const table of fake.tablesTouched) expect(Object.keys(READ_COLUMNS)).toContain(table);
    for (const write of fake.writes) {
      expect(write.method).not.toBe("DELETE");
      expect(Object.keys(WRITE_COLUMNS)).toContain(write.table);
    }
    for (const request of fake.requests) {
      expect(request.params.get("select"), `${request.table} select`).not.toMatch(/\*|\(/);
    }
  });
});

describe("safety: Kagu OS access is always as Majed, never the service role", () => {
  it("kaguos client: refuses the service role key in place of the anon key", () => {
    const fake = kaguosFixture();
    expect(() => clientFor(fake, { anonKey: makeJwt({ role: "service_role" }) })).toThrow(OffLimitsError);
    expect(() => clientFor(fake, { anonKey: "sb_secret_abc123" })).toThrow(OffLimitsError);
  });

  it("kaguos client: refuses a service role session token before sending anything", async () => {
    const fake = kaguosFixture();
    const client = clientFor(fake, { token: makeJwt({ role: "service_role", sub: "x" }) });
    await expect(client.select("projects", z.object({ id: z.string() }))).rejects.toThrow(OffLimitsError);
    expect(fake.requests).toEqual([]);
  });

  it("kaguos client: refuses a token that is not a signed-in user's", async () => {
    const fake = kaguosFixture();
    const client = clientFor(fake, { token: ANON_KEY });
    await expect(client.select("projects", z.object({ id: z.string() }))).rejects.toThrow("not a signed-in user");
    expect(fake.requests).toEqual([]);
  });

  it("kaguos tools: every request carries Majed's own session and the anon key", async () => {
    const fake = kaguosFixture();
    await exerciseEverything(createToolPackage(fake.host()) as ToolPackage);
    expect(fake.requests.length).toBeGreaterThan(10);
    for (const request of fake.requests) {
      expect(request.headers["authorization"]).toBe(`Bearer ${MAJED_TOKEN}`);
      expect(request.headers["apikey"]).toBe(ANON_KEY);
    }
  });

  it("kaguos package: reads only the URL and anon key from the environment, never a service role key", async () => {
    const fake = kaguosFixture();
    const read = new Set<string>();
    const host = fake.host();
    const env = host.env;
    await exerciseEverything(
      createToolPackage({
        ...host,
        env: (name) => {
          read.add(name);
          return env(name);
        },
      }) as ToolPackage,
    );
    expect([...read].sort()).toEqual(["KAGUOS_SUPABASE_ANON_KEY", "KAGUOS_SUPABASE_URL"]);
  });

  it("kaguos tools: a draft that runs while the session is the service role is refused and changes nothing", async () => {
    const fake = kaguosFixture();
    const pkg = createToolPackage(
      fake.host({ kaguos: { accessToken: async () => makeJwt({ role: "service_role" }) } }),
    ) as ToolPackage;
    const gateway = new ToolGateway({ packages: [pkg], store: new InMemoryDraftStore() });
    const drafted = await gateway.call("add_comms_note", { body: "hello" }, fakeContext());
    if (!drafted.ok || drafted.kind !== "draft") throw new Error("expected a draft");
    const done = await gateway.approve(drafted.draft.id, OWNER, drafted.draft.payloadHash);
    expect(done.status).toBe("failed");
    expect(done.error).toMatch(/service role/);
    expect(fake.requests).toEqual([]);
  });
});
