import type { ExecuteContext, HostServices, ToolContext, ToolPackageFactory } from "@assistant/mcp-server";
import { z } from "zod";
import { KaguosClient, KaguosError } from "./client.js";
import { createReadTools } from "./read-tools.js";
import { createWriteTools } from "./write-tools.js";

export { OFF_LIMITS_TABLES, READ_COLUMNS, WRITE_COLUMNS } from "./allowlist.js";

/**
 * The kaguos tool package: Kagu OS, signed in as Majed through the brain's
 * shared session (`host.kaguos`), never the service role key. Every request
 * goes through `KaguosClient`, which enforces the table allowlist.
 */
export const createToolPackage: ToolPackageFactory = (host) => {
  const connect = (ctx: ToolContext | ExecuteContext): KaguosClient => {
    const url = host.env("KAGUOS_SUPABASE_URL");
    const anonKey = host.env("KAGUOS_SUPABASE_ANON_KEY");
    if (!url || !anonKey) {
      throw new KaguosError("Kagu OS is not configured: set KAGUOS_SUPABASE_URL and KAGUOS_SUPABASE_ANON_KEY in .env.local.");
    }
    return new KaguosClient({
      url,
      anonKey,
      accessToken: () => host.kaguos.accessToken(),
      fetch: host.fetch,
      signal: ctx.signal,
    });
  };
  const now = () => host.now();

  return {
    name: "kaguos",
    tools: [...createReadTools(connect, now), ...createWriteTools(connect, now)],
    doctor: [{ name: "session", run: () => checkSession(host) }],
  };
};

/** `pnpm run doctor`: Majed's session works and reads a project, as himself. */
async function checkSession(host: HostServices) {
  if (!host.env("KAGUOS_SUPABASE_URL") || !host.env("KAGUOS_SUPABASE_ANON_KEY")) {
    return { status: "fail" as const, detail: "Kagu OS is not configured", fix: "set KAGUOS_SUPABASE_URL and KAGUOS_SUPABASE_ANON_KEY" };
  }
  try {
    const client = new KaguosClient({
      url: host.env("KAGUOS_SUPABASE_URL") ?? "",
      anonKey: host.env("KAGUOS_SUPABASE_ANON_KEY") ?? "",
      accessToken: () => host.kaguos.accessToken(),
      fetch: host.fetch,
    });
    await client.userId();
    await client.select("projects", z.object({ id: z.string() }), { limit: 1 });
    return { status: "ok" as const, detail: "signed in as Majed; projects readable" };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { status: "fail" as const, detail: message.slice(0, 300), fix: "run: pnpm run login" };
  }
}
