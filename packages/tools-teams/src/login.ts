/**
 * The Teams sign-in and what it finds. Runs the device-code flow against the
 * BAU tenant, saves only the refresh token in the Keychain, and probes each
 * capability so the outcome (works, or blocked with an AADSTS or HTTP code)
 * is recorded. Tokens are never printed.
 */
import type { HostServices } from "@assistant/mcp-server";
import { z } from "zod";
import {
  pollDeviceCode,
  refreshTokens,
  startDeviceCode,
  TeamsAuthError,
  type AppRegistration,
  type Tokens,
} from "./auth.js";
import {
  BASE_SCOPES,
  CAPABILITIES,
  CAPABILITIES_SECRET,
  CAPABILITY_LABEL,
  CHANNEL_POSTS_SCOPE,
  CHANNEL_SEND_SCOPE,
  CHAT_SEND_SCOPE,
  GRANTED_SCOPES_SECRET,
  REFRESH_TOKEN_SECRET,
  type CapabilityReport,
} from "./config.js";
import { GRAPH_BASE } from "./graph.js";

export interface LoginFlags {
  /** Also ask for ChannelMessage.Read.All, which needs admin approval. */
  channelPosts: boolean;
  /** Also ask for the send scopes, so approved drafts can post. */
  send: boolean;
}

export interface LoginDeps {
  fetch: typeof fetch;
  secrets: HostServices["secrets"];
  app: AppRegistration;
  flags: LoginFlags;
  print(line: string): void;
  sleep(ms: number): Promise<void>;
  now(): number;
}

const HINTS: Record<string, string> = {
  AADSTS700016: "BAU does not know this client id. Check TEAMS_CLIENT_ID and that the app was registered in the BAU tenant.",
  AADSTS7000218: "Turn on Authentication > Allow public client flows in the app registration.",
  AADSTS90002: "The tenant id is wrong. Check TEAMS_TENANT_ID.",
  AADSTS50020: "This account is not in the tenant the app was registered in.",
};

function describeAuth(error: unknown): string {
  if (!(error instanceof TeamsAuthError)) return error instanceof Error ? error.message : "failed";
  const hint = error.code ? HINTS[error.code] : undefined;
  return `${error.message}${hint ? ` ${hint}` : ""}`;
}

async function deviceSignIn(deps: LoginDeps, scopes: readonly string[]): Promise<Tokens & { refreshToken: string }> {
  const code = await startDeviceCode({ fetch: deps.fetch, app: deps.app, scopes });
  deps.print(`\nOpen ${code.verificationUri} and enter the code ${code.userCode}`);
  deps.print("Sign in with your BAU account and note exactly what the screen says (a consent prompt, or 'Need admin approval').\n");
  return pollDeviceCode({ fetch: deps.fetch, app: deps.app, code, sleep: deps.sleep, now: deps.now });
}

const ValueSchema = z.object({ value: z.array(z.unknown()) });

/** Calls one Graph endpoint and says whether it worked, or the code that blocked it. */
async function probe(doFetch: typeof fetch, token: string, path: string): Promise<{ status: "works" | "blocked"; code?: string }> {
  try {
    const response = await doFetch(`${GRAPH_BASE}${path}`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20_000) });
    if (response.ok) return { status: "works" };
    const body: unknown = await response.json().catch(() => undefined);
    const code = z.object({ error: z.object({ code: z.string().optional() }) }).safeParse(body).data?.error.code;
    return { status: "blocked", code: `HTTP ${response.status}${code ? ` ${code}` : ""}` };
  } catch {
    return { status: "blocked", code: "network error" };
  }
}

async function firstChannel(doFetch: typeof fetch, token: string): Promise<{ team: string; channel: string } | undefined> {
  try {
    const get = async (path: string) => {
      const r = await doFetch(`${GRAPH_BASE}${path}`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20_000) });
      const parsed = ValueSchema.safeParse(await r.json().catch(() => undefined));
      return parsed.success ? parsed.data.value : [];
    };
    const Id = z.object({ id: z.string() });
    const team = Id.safeParse((await get("/me/joinedTeams?$top=1"))[0]);
    if (!team.success) return undefined;
    const channel = Id.safeParse((await get(`/teams/${encodeURIComponent(team.data.id)}/channels?$top=1`))[0]);
    return channel.success ? { team: team.data.id, channel: channel.data.id } : undefined;
  } catch {
    return undefined;
  }
}

export async function probeCapabilities(doFetch: typeof fetch, tokens: Tokens, adminBlock?: string): Promise<CapabilityReport> {
  const token = tokens.accessToken;
  const granted = new Set(tokens.scopes.map((s) => s.toLowerCase()));
  const week = new Date();
  const later = new Date(week.getTime() + 24 * 3600_000);
  const report: CapabilityReport = {
    chats: await probe(doFetch, token, "/me/chats?$top=1"),
    assignments: await probe(doFetch, token, `/me/calendarView?startDateTime=${week.toISOString()}&endDateTime=${later.toISOString()}&$top=1`),
    files: await probe(doFetch, token, "/me/drive/root?$select=id"),
    mail: await probe(doFetch, token, "/me/messages?$top=1&$select=id"),
  };
  if (granted.has(CHANNEL_POSTS_SCOPE.toLowerCase())) {
    const place = await firstChannel(doFetch, token);
    report.channel_posts = place
      ? await probe(doFetch, token, `/teams/${encodeURIComponent(place.team)}/channels/${encodeURIComponent(place.channel)}/messages?$top=1`)
      : { status: "blocked", code: "no team or channel to test" };
  } else {
    report.channel_posts = { status: "blocked", code: adminBlock ?? "scope not requested" };
  }
  return report;
}

/** Runs the whole sign-in and returns what it found. */
export async function runLogin(deps: LoginDeps): Promise<CapabilityReport> {
  const extra = [...(deps.flags.channelPosts ? [CHANNEL_POSTS_SCOPE] : []), ...(deps.flags.send ? [CHAT_SEND_SCOPE, CHANNEL_SEND_SCOPE] : [])];
  let adminBlock: string | undefined;
  let tokens: Tokens & { refreshToken: string };
  try {
    tokens = await deviceSignIn(deps, [...BASE_SCOPES, ...extra]);
  } catch (error) {
    if (error instanceof TeamsAuthError && error.needsAdmin && extra.length > 0) {
      // Record the admin-approval outcome on its own, then sign in with what needs no approval.
      adminBlock = error.code ? `needs BAU IT approval, ${error.code}` : "needs BAU IT approval";
      deps.print(`\nBAU asked for admin approval (${error.code ?? "no code"}). Recording that, then signing in again without the extra permissions.`);
      tokens = await deviceSignIn(deps, BASE_SCOPES);
    } else {
      throw error;
    }
  }
  await deps.secrets.set(REFRESH_TOKEN_SECRET, tokens.refreshToken);
  // The sign-in response lists only the scopes it granted; a refresh lists everything consented.
  const refreshed = await refreshTokens({ fetch: deps.fetch, app: deps.app, refreshToken: tokens.refreshToken }).catch(() => tokens);
  if (refreshed.refreshToken) await deps.secrets.set(REFRESH_TOKEN_SECRET, refreshed.refreshToken);
  await deps.secrets.set(GRANTED_SCOPES_SECRET, refreshed.scopes.join(" "));

  const report = await probeCapabilities(deps.fetch, refreshed, adminBlock);
  await deps.secrets.set(CAPABILITIES_SECRET, JSON.stringify(report));
  deps.print("\nWhat this sign-in can reach:");
  for (const capability of CAPABILITIES) {
    const result = report[capability];
    if (!result) continue;
    deps.print(`  ${CAPABILITY_LABEL[capability].padEnd(24)} ${result.status === "works" ? "works" : `blocked${result.code ? ` (${result.code})` : ""}`}`);
  }
  deps.print("\nSaved the sign-in in the Keychain. Run pnpm run doctor to check it.");
  return report;
}
