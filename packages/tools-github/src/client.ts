/**
 * Read-only GitHub REST client. It can only send GET requests to
 * api.github.com, and only for repos owned by KaguSoftware or by Majed.
 */
import { z } from "zod";

export const API = "https://api.github.com";
export const KAGU_ORG = "KaguSoftware";
const TIMEOUT_MS = 20_000;
const REPO_CACHE_MS = 5 * 60 * 1000;

export class GithubError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GithubError";
  }
}

export interface GithubClientOptions {
  token: () => Promise<string>;
  fetch: typeof fetch;
  now?: () => number;
}

const RepoRow = z.object({
  name: z.string(),
  full_name: z.string(),
  owner: z.object({ login: z.string() }),
  archived: z.boolean().optional(),
});
export type RepoRow = z.infer<typeof RepoRow>;
const User = z.object({ login: z.string() });
const GithubErrorBody = z.object({ message: z.string() });

export type Scope = "kagusoftware" | "mine" | "all";

export class GithubClient {
  private readonly now: () => number;
  private login: Promise<string> | undefined;
  private repos: { at: number; list: Promise<RepoRow[]> } | undefined;

  constructor(private readonly options: GithubClientOptions) {
    this.now = options.now ?? Date.now;
  }

  /** GET only. Returns undefined for a 404 when `optional` is set. */
  async get<S extends z.ZodType>(
    path: string,
    schema: S,
    params: Record<string, string> = {},
    options: { optional?: boolean; signal?: AbortSignal } = {},
  ): Promise<z.infer<S> | undefined> {
    if (!path.startsWith("/") || path.includes("..") || path.includes("//")) throw new GithubError("Bad GitHub path.");
    const url = new URL(path, API);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    if (url.origin !== API) throw new GithubError("The GitHub tools only talk to api.github.com.");

    const signals = [AbortSignal.timeout(TIMEOUT_MS)];
    if (options.signal) signals.push(options.signal);
    let response: Response;
    try {
      response = await this.options.fetch(url.toString(), {
        method: "GET",
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${await this.options.token()}`,
          "x-github-api-version": "2022-11-28",
          "user-agent": "majed-assistant",
        },
        signal: AbortSignal.any(signals),
      });
    } catch (error) {
      if (error instanceof GithubError) throw error;
      throw new GithubError("Could not reach GitHub. Check the network.");
    }
    const body: unknown = await response.json().catch(() => undefined);
    if (response.status === 404 && options.optional) return undefined;
    if (!response.ok) {
      const reason = GithubErrorBody.safeParse(body);
      if (response.status === 401) throw new GithubError("GitHub refused the token. Check it with: pnpm run doctor");
      if (response.status === 403 || response.status === 429) {
        throw new GithubError(`GitHub said no (${response.status}): ${reason.success ? reason.data.message.slice(0, 200) : "rate limited"}.`);
      }
      throw new GithubError(`GitHub returned ${response.status}${reason.success ? `: ${reason.data.message.slice(0, 200)}` : ""}.`);
    }
    const parsed = schema.safeParse(body);
    if (!parsed.success) throw new GithubError(`GitHub returned ${path} in an unexpected shape.`);
    return parsed.data;
  }

  async require<S extends z.ZodType>(path: string, schema: S, params?: Record<string, string>, signal?: AbortSignal): Promise<z.infer<S>> {
    const result = await this.get(path, schema, params, signal ? { signal } : {});
    if (result === undefined) throw new GithubError(`GitHub returned nothing for ${path}.`);
    return result;
  }

  /** The login of the account the token belongs to: Majed. */
  async me(signal?: AbortSignal): Promise<string> {
    this.login ??= this.require("/user", User, {}, signal).then((u) => u.login);
    this.login.catch(() => (this.login = undefined));
    return this.login;
  }

  /** The search qualifiers for a scope, e.g. `org:KaguSoftware user:majed`. */
  async ownerQualifiers(scope: Scope, signal?: AbortSignal): Promise<string> {
    const parts: string[] = [];
    if (scope !== "mine") parts.push(`org:${KAGU_ORG}`);
    if (scope !== "kagusoftware") parts.push(`user:${await this.me(signal)}`);
    return parts.join(" ");
  }

  /** Every repo the tools may read: KaguSoftware's and Majed's own. Cached for five minutes. */
  async allowedRepos(signal?: AbortSignal): Promise<RepoRow[]> {
    if (this.repos && this.now() - this.repos.at < REPO_CACHE_MS) return this.repos.list;
    const list = (async () => {
      const [org, mine] = await Promise.all([
        this.paged(`/orgs/${KAGU_ORG}/repos`, { type: "all" }, signal),
        this.paged("/user/repos", { affiliation: "owner" }, signal),
      ]);
      const seen = new Set<string>();
      return [...org, ...mine].filter((r) => !seen.has(r.full_name) && seen.add(r.full_name));
    })();
    this.repos = { at: this.now(), list };
    list.catch(() => (this.repos = undefined));
    return list;
  }

  /**
   * Finds one allowed repo from "owner/name", "name" or a loose name such as
   * "Sabrina Tourism". Refuses repos outside KaguSoftware and Majed's own.
   */
  async resolveRepo(ref: string, signal?: AbortSignal): Promise<RepoRow> {
    const repos = await this.allowedRepos(signal);
    const trimmed = ref.trim().replace(/^https:\/\/github\.com\//i, "").replace(/\.git$/i, "").replace(/\/$/, "");
    if (trimmed.includes("/")) {
      const found = repos.find((r) => r.full_name.toLowerCase() === trimmed.toLowerCase());
      if (!found) {
        throw new GithubError(`"${trimmed}" is not a KaguSoftware repo or one of Majed's own, so the GitHub tools cannot read it.`);
      }
      return found;
    }
    const wanted = normalise(trimmed);
    const exact = repos.filter((r) => normalise(r.name) === wanted);
    const pick = exact.find((r) => r.owner.login === KAGU_ORG) ?? (exact.length === 1 ? exact[0] : undefined);
    if (pick) return pick;
    const partial = repos.filter((r) => normalise(r.name).includes(wanted));
    if (partial.length === 1 && partial[0]) return partial[0];
    if (partial.length === 0 && exact.length === 0) {
      throw new GithubError(`No KaguSoftware repo or repo of Majed's matches "${trimmed}".`);
    }
    const options = (exact.length > 0 ? exact : partial).map((r) => r.full_name);
    throw new GithubError(`Several repos match "${trimmed}": ${options.slice(0, 10).join(", ")}. Say which one.`);
  }

  private async paged(path: string, params: Record<string, string>, signal?: AbortSignal): Promise<RepoRow[]> {
    const all: RepoRow[] = [];
    for (let page = 1; page <= 10; page += 1) {
      const rows = await this.require(path, z.array(RepoRow), { ...params, per_page: "100", page: String(page) }, signal);
      all.push(...rows);
      if (rows.length < 100) break;
    }
    return all;
  }
}

function normalise(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, "");
}
