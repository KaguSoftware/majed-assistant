import { InMemoryDraftStore, ToolGateway, type ToolPackage } from "@assistant/mcp-server";
import { fakeContext, fakeHost, OTHER_ADMIN } from "@assistant/mcp-server/testing";
import { describe, expect, it } from "vitest";
import { createGithubPackage, createToolPackage } from "./index.js";
import { githubFixture, TOKEN } from "./testing/fake-github.js";

async function setup() {
  const fake = githubFixture();
  const pkg = (await createToolPackage(await fake.host())) as ToolPackage;
  const gateway = new ToolGateway({ packages: [pkg], store: new InMemoryDraftStore() });
  const read = async (name: string, input: unknown, ctx = fakeContext()) => {
    const result = await gateway.call(name, input, ctx);
    if (!result.ok || result.kind !== "read") throw new Error(`${name} failed: ${JSON.stringify(result)}`);
    return result.output as any;
  };
  return { fake, pkg, gateway, read };
}

describe("github tools", () => {
  it("list_issues: counts open issues in one repo exactly, without pull requests or closed issues", async () => {
    const { read } = await setup();
    const out = await read("list_issues", { repo: "TouchPadel" });
    expect(out.scope).toBe("repo:KaguSoftware/TouchPadel");
    expect(out.total).toBe(2);
    expect(out.items.map((i: any) => i.number)).toEqual([42, 43]);
    expect(out.items[0]).not.toHaveProperty("body");
  });

  it("list_issues: a bare repo name prefers KaguSoftware over Majed's repo of the same name", async () => {
    const { read } = await setup();
    expect((await read("list_issues", { repo: "touchpadel" })).scope).toBe("repo:KaguSoftware/TouchPadel");
    expect((await read("list_issues", { repo: "majed/TouchPadel" })).scope).toBe("repo:majed/TouchPadel");
  });

  it("list_issues: finds a repo from a loose project name such as 'Sabrina Tourism'", async () => {
    const { read } = await setup();
    const out = await read("list_issues", { repo: "Sabrina Tourism" });
    expect(out.items.map((i: any) => i.title)).toEqual(["PDF export crashes"]);
  });

  it("list_issues: with no repo, searches KaguSoftware only by default, and Majed's own repos when asked", async () => {
    const { read } = await setup();
    expect((await read("list_issues", {})).total).toBe(3);
    expect((await read("list_issues", { scope: "mine" })).items.map((i: any) => i.repo)).toEqual(["majed/majed-assistant"]);
    expect((await read("list_issues", { scope: "all" })).total).toBe(4);
  });

  it("list_issues: closed issues and labels filter as asked", async () => {
    const { read } = await setup();
    expect((await read("list_issues", { repo: "TouchPadel", state: "closed" })).items.map((i: any) => i.number)).toEqual([40]);
    expect((await read("list_issues", { repo: "TouchPadel", label: "bug" })).total).toBe(1);
  });

  it("list_prs: lists every open PR across KaguSoftware with repo, number, title and draft flag", async () => {
    const { read } = await setup();
    const out = await read("list_prs", {});
    expect(out.total).toBe(2);
    expect(out.items.map((i: any) => [i.repo, i.number, i.title, i.draft])).toEqual([
      ["KaguSoftware/TouchPadel", 44, "Fix booking time", false],
      ["KaguSoftware/sabrina-tourism", 8, "Add Arabic PDF", true],
    ]);
  });

  it("repo_summary: uses exact issue and PR counts, not GitHub's open_issues_count, which mixes them", async () => {
    const { read } = await setup();
    const out = await read("repo_summary", { repo: "TouchPadel" });
    expect(out).toMatchObject({
      repo: "KaguSoftware/TouchPadel",
      openIssues: 2,
      openPrs: 1,
      defaultBranch: "main",
      latestRelease: { tag: "v1.4.0" },
    });
    expect(out.latestCommits[0]).toEqual({ sha: "abcdef0", message: "fix: booking time zone", author: "Majed", date: "2026-12-04T10:00:00Z" });
  });

  it("repo_summary: an empty repo with no release still summarises", async () => {
    const { read } = await setup();
    expect(await read("repo_summary", { repo: "kagu-os" })).toMatchObject({ latestCommits: [], latestRelease: null, openPrs: 0 });
  });

  it("github tools: an unknown or ambiguous repo is a plain error", async () => {
    const { gateway, fake } = await setup();
    // Before the first call: the repo list is cached for five minutes.
    fake.repos.push({ owner: "KaguSoftware", name: "sabrina-admin" });
    const unknown = await gateway.call("list_issues", { repo: "nonexistent" }, fakeContext());
    expect(unknown).toMatchObject({ ok: false, error: { message: expect.stringContaining("No KaguSoftware repo") } });
    const ambiguous = await gateway.call("list_issues", { repo: "sabrina" }, fakeContext());
    expect(ambiguous).toMatchObject({ ok: false, error: { message: expect.stringContaining("Several repos match") } });
  });

  it("github tools: another admin can read Kagu work on GitHub", async () => {
    const { read } = await setup();
    expect((await read("list_prs", {}, fakeContext({ caller: OTHER_ADMIN }))).total).toBe(2);
  });

  it("github token: the Keychain comes first, then GITHUB_TOKEN, then the gh CLI", async () => {
    const fake = githubFixture();
    const call = async (host: ReturnType<typeof fakeHost>, gh?: string) => {
      const pkg = createGithubPackage(host, { ghToken: async () => gh });
      const gateway = new ToolGateway({ packages: [pkg], store: new InMemoryDraftStore() });
      return gateway.call("list_prs", {}, fakeContext());
    };
    expect(await call(fakeHost({ fetch: fake.fetch, envVars: { GITHUB_TOKEN: TOKEN } }))).toMatchObject({ ok: true });
    expect(await call(fakeHost({ fetch: fake.fetch }), TOKEN)).toMatchObject({ ok: true });
    expect(await call(fakeHost({ fetch: fake.fetch }))).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining("No GitHub token") },
    });
  });

  it("github doctor: reports the signed-in account and KaguSoftware access", async () => {
    const { pkg } = await setup();
    expect(await pkg.doctor?.[0]?.run()).toEqual({ status: "ok", detail: "signed in as majed; KaguSoftware readable" });
  });

  it("github doctor: a bad token is a failure with a fix", async () => {
    const fake = githubFixture();
    const pkg = createGithubPackage(fakeHost({ fetch: fake.fetch, envVars: { GITHUB_TOKEN: "wrong" } }), { ghToken: async () => undefined });
    expect(await pkg.doctor?.[0]?.run()).toMatchObject({ status: "fail", detail: expect.stringContaining("refused the token") });
  });
});
