import type { HostServices } from "@assistant/mcp-server";
import { z } from "zod";

const EXPO_PUSH_URL = "https://exp.host/--/api/v2/push/send";
const TokenRows = z.array(z.object({ token: z.string().regex(/^Expo(nent)?PushToken\[[A-Za-z0-9_-]+\]$/), user_id: z.string() }));
const ExpoResponse = z.object({ data: z.array(z.object({ status: z.enum(["ok", "error"]) })) });

export interface Notifier {
  /** Throws if nothing went out. Only a fixed title and short line are ever passed: never summary text. */
  notify(title: string, body: string): Promise<void>;
}

/** Push to Majed's own devices through his own Kagu OS session (never the service role key). Undefined when Kagu OS is not configured. */
export function kaguosNotifier(host: HostServices): Notifier | undefined {
  const url = host.env("KAGUOS_SUPABASE_URL")?.replace(/\/+$/, "");
  const anonKey = host.env("KAGUOS_SUPABASE_ANON_KEY");
  // Majed's user id: tokens are asked for and checked against it, so a push never reaches another admin.
  const owner = host.env("ASSISTANT_OWNER_USER_ID");
  if (!url || !anonKey || !owner) return undefined;
  return {
    async notify(title, body) {
      const accessToken = await host.kaguos.accessToken();
      const response = await host.fetch(`${url}/rest/v1/push_tokens?select=token,user_id&user_id=eq.${encodeURIComponent(owner)}`, { headers: { apikey: anonKey, Authorization: `Bearer ${accessToken}` } });
      if (!response.ok) throw new Error(`Kagu OS refused the push token request (${response.status})`);
      const rows = TokenRows.parse(await response.json());
      if (rows.length === 0) throw new Error("no device of Majed's has registered for push in the Kagu OS app");
      // Pushes go to Majed's devices only, whatever row-level security lets this session read.
      if (rows.some((r) => r.user_id !== owner)) throw new Error("push tokens came back for someone other than Majed");
      const sent = await host.fetch(EXPO_PUSH_URL, {
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify(rows.map(({ token }) => ({ to: token, title, body, sound: "default", channelId: "default", data: { url: "/" }, threadId: "morning-summary" }))),
      });
      if (!sent.ok) throw new Error(`Expo push failed (${sent.status})`);
      if (!ExpoResponse.parse(await sent.json()).data.some((t) => t.status === "ok")) throw new Error("Expo accepted no push");
    },
  };
}
