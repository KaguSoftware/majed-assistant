import { InMemoryDraftStore, ToolGateway } from "@assistant/mcp-server";
import { fakeContext } from "@assistant/mcp-server/testing";
import { mkdtemp, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { currentTerm } from "./config.js";
import { CAPABILITIES_SECRET, GRANTED_SCOPES_SECRET, REFRESH_TOKEN_SECRET } from "./config.js";
import { CHANNEL_MESSAGES, DEFAULT_SCOPES, DOWNLOAD_HOST, fakeTeams, type FakeOptions } from "./fake-graph.js";
import { createTeamsPackage } from "./index.js";
import { runLogin } from "./login.js";
import { syncCourseFiles, safeSegment } from "./files-sync.js";
import { ChannelFiles } from "./sources.js";
import { TeamsAuth } from "./auth.js";
import { GraphClient } from "./graph.js";
import { createContext } from "./context.js";

const WITH_CHANNELS = [...DEFAULT_SCOPES, "ChannelMessage.Read.All"];

function setup(options: FakeOptions = {}) {
  const fake = fakeTeams(options);
  const host = fake.host();
  const gateway = new ToolGateway({ packages: [createTeamsPackage(host)], store: new InMemoryDraftStore() });
  const call = async (name: string, input: unknown = {}) => {
    const result = await gateway.call(name, input, fakeContext());
    if (!result.ok) throw new Error(`${name}: ${result.error.code}: ${result.error.message}`);
    return result;
  };
  const read = async <T>(name: string, input: unknown = {}): Promise<T> => {
    const result = await call(name, input);
    if (result.kind !== "read") throw new Error("expected a read result");
    return result.output as T;
  };
  return { fake, host, gateway, call, read };
}

interface Assignments {
  from: string;
  to: string;
  assignments: Array<{ class: string; title: string; due: string }>;
  message?: string;
}
interface Activity {
  items: Array<{ source: string; where: string; author: string; text: string; fromProfessor: boolean; mention?: boolean }>;
  coverage: { channels: string; notes: string[] };
  problems: Array<{ part: string; message: string }>;
}
interface Files {
  files: Array<{ team: string; channel: string; name: string; sharedBy: string }>;
  problems: unknown[];
}

describe("teams_assignments", () => {
  it("assignments: lists exactly the assignments due in the fixed week with class and due time", async () => {
    const { read } = setup();
    const out = await read<Assignments>("teams_assignments");
    expect(out.from).toBe("2026-12-07");
    expect(out.to).toBe("2026-12-13");
    expect(out.assignments.map((a) => `${a.due} ${a.title}`)).toEqual([
      "2026-12-10T23:59 Milestone 2 Report",
      "2026-12-11T12:00 Lab 4: Joins",
      "2026-12-13T20:00 Packet Tracer Quiz",
    ]);
    expect(out.assignments[0]?.class).toBe("(BAU) SEN3999 (1) Mini Project 26/27 (1)");
  });

  it("assignments: the invitation repeat of the same assignment is listed once", async () => {
    const { read } = setup();
    const out = await read<Assignments>("teams_assignments");
    expect(out.assignments.filter((a) => a.title === "Milestone 2 Report")).toHaveLength(1);
  });

  it("assignments: the assignment due next week is left out, and shows up when asked for next week", async () => {
    const { read } = setup();
    const week = await read<Assignments>("teams_assignments");
    expect(week.assignments.map((a) => a.title)).not.toContain("Final Presentation Slides");
    const next = await read<Assignments>("teams_assignments", { from: "2026-12-14", to: "2026-12-20" });
    expect(next.assignments.map((a) => a.title)).toEqual(["Final Presentation Slides"]);
  });

  it("assignments: a meeting without the assignment sentence is not an assignment", async () => {
    const { read } = setup();
    const out = await read<Assignments>("teams_assignments", { from: "2026-12-09", to: "2026-12-09" });
    expect(out.assignments).toEqual([]);
    expect(out.message).toBeDefined();
  });

  it("assignments: needs only Calendars.Read, never the education permissions", async () => {
    const { read, fake } = setup({ scopes: ["offline_access", "Calendars.Read"] });
    await read("teams_assignments");
    expect(fake.graphRequests().some((r) => r.url.pathname.includes("/education"))).toBe(false);
  });

  it("assignments: a reversed date range is refused", async () => {
    const { gateway } = setup();
    const result = await gateway.call("teams_assignments", { from: "07-12-2026" }, fakeContext());
    expect(result).toMatchObject({ ok: false, error: { code: "invalid_input" } });
  });
});

describe("teams_activity", () => {
  it("activity: reports the professor's posts from today with channel and text, not classmates' as hers", async () => {
    const { read } = setup({ scopes: WITH_CHANNELS });
    const out = await read<Activity>("teams_activity", { professorsOnly: true });
    expect(out.coverage.channels).toBe("full");
    const posts = out.items.filter((i) => i.source === "channel");
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({ where: "(BAU) SEN3999 (1) Mini Project 26/27 (1) › General", author: "Dr. Layla Haddad", fromProfessor: true });
    expect(posts[0]?.text).toContain("Milestone 2 report");
  });

  it("activity: classmates' posts are present but not marked as the professor's", async () => {
    const { read } = setup({ scopes: WITH_CHANNELS });
    const out = await read<Activity>("teams_activity");
    const omar = out.items.find((i) => i.author === "Omar Saleh" && i.source === "channel");
    expect(omar?.fromProfessor).toBe(false);
  });

  it("activity: yesterday's posts, system events and old-term classes are left out of today", async () => {
    const { read } = setup({ scopes: WITH_CHANNELS });
    const out = await read<Activity>("teams_activity");
    const texts = out.items.map((i) => i.text).join("\n");
    expect(texts).not.toContain("Slides for week 14");
    expect(texts).not.toContain("Lab 4 is posted");
    expect(texts).not.toContain("system event");
    expect(texts).not.toContain("Old class post");
  });

  it("activity: days=2 brings in yesterday's posts", async () => {
    const { read } = setup({ scopes: WITH_CHANNELS });
    const out = await read<Activity>("teams_activity", { days: 2, professorsOnly: true });
    expect(out.items.map((i) => i.author).sort()).toEqual(["Dr. Layla Haddad", "Dr. Layla Haddad", "Dr. Nabil Farah"]);
  });

  it("activity: Majed's own messages are not reported back to him", async () => {
    const { read } = setup({ scopes: WITH_CHANNELS });
    const out = await read<Activity>("teams_activity");
    expect(out.items.some((i) => i.author === "Majed Test")).toBe(false);
    expect(out.items.some((i) => i.source === "chat" && i.where === "SmartFil" && i.author === "Kemal Aydin")).toBe(true);
  });

  it("activity: without channel-post approval, channels come from missed-activity mail and the answer says coverage is partial", async () => {
    const { read } = setup();
    const out = await read<Activity>("teams_activity");
    expect(out.coverage.channels).toBe("partial");
    expect(out.coverage.notes.join(" ")).toMatch(/partial/i);
    expect(out.coverage.notes.join(" ")).toMatch(/BAU IT/);
    const mail = out.items.filter((i) => i.source === "mail");
    expect(mail.map((m) => m.author).sort()).toEqual(["Dr. Layla Haddad", "Omar Saleh"]);
    expect(mail.find((m) => m.author === "Omar Saleh")).toMatchObject({ mention: true, where: "(BAU) SEN3999 (1) Mini Project 26/27 (1)" });
    expect(mail.some((m) => m.text.includes("Not from Teams"))).toBe(false);
  });

  it("activity: one missing scope does not fail the tool, the other parts still answer", async () => {
    const { read } = setup({ scopes: ["offline_access", "Mail.Read"] });
    const out = await read<Activity>("teams_activity");
    expect(out.items.every((i) => i.source === "mail")).toBe(true);
    expect(out.coverage.notes.join(" ")).toMatch(/Chat\.Read/);
  });

  it("activity: with no channel route at all it says so instead of reporting a quiet day", async () => {
    const { read } = setup({ scopes: ["offline_access", "Chat.Read"] });
    const out = await read<Activity>("teams_activity");
    expect(out.coverage.channels).toBe("none");
    expect(out.coverage.notes.join(" ")).toMatch(/not available/);
  });

  it("activity: one unreadable channel keeps the other channels' posts, names that channel and marks coverage partial", async () => {
    const { read } = setup({ scopes: WITH_CHANNELS, forbid: ["/channels/c-sen-gen/messages"] });
    const out = await read<Activity>("teams_activity");
    expect(out.problems.map((p) => p.part)).toEqual(["(BAU) SEN3999 (1) Mini Project 26/27 (1) › General"]);
    expect(out.coverage.channels).toBe("partial");
    expect(out.coverage.notes.join(" ")).toMatch(/could not be read/);
    expect(out.items.some((i) => i.source === "channel" && i.text === "Anyone have the lab 4 schema?")).toBe(true);
    expect(out.items.some((i) => i.source === "chat")).toBe(true);
  });

  it("activity: one unreadable chat keeps the other chats and is reported as a problem", async () => {
    const { read } = setup({ forbid: ["/chats/19:smartfil@thread.v2/messages"] });
    const out = await read<Activity>("teams_activity", { days: 3 });
    expect(out.problems.map((p) => p.part)).toEqual(["chat: SmartFil"]);
    expect(out.items.filter((i) => i.source === "chat").map((i) => i.text)).toEqual(["See you at the lab on Monday."]);
    expect(out.coverage.notes.join(" ")).toMatch(/Some chats could not be read/);
  });

  it("activity: only the current term's teams are read", async () => {
    const { read, fake } = setup({ scopes: WITH_CHANNELS });
    await read("teams_activity");
    expect(fake.graphRequests().some((r) => r.url.pathname.includes("t-old"))).toBe(false);
  });

  it("activity: an HTML message body comes back as plain text", async () => {
    const { read } = setup({
      scopes: WITH_CHANNELS,
      channelMessages: { ...CHANNEL_MESSAGES, "c-net-gen": [{ id: "x", at: "2026-12-09T08:30:00Z", from: { id: "u-r", name: "Dr. Rima Khoury" }, text: "Quiz <b>Friday</b> &amp; labs" }] },
    });
    const out = await read<Activity>("teams_activity", { professorsOnly: true });
    expect(out.items.find((i) => i.author === "Dr. Rima Khoury")?.text).toBe("Quiz Friday & labs");
  });
});

describe("teams_files", () => {
  it("files: lists the three files in the SEN3999 channel with who shared them, and no folders", async () => {
    const { read } = setup();
    const out = await read<Files>("teams_files", { team: "SEN3999" });
    expect(out.files.map((f) => `${f.name} / ${f.sharedBy}`).sort()).toEqual([
      "SEN3999 syllabus.pdf / Dr. Layla Haddad",
      "Milestone template.docx / Dr. Layla Haddad",
      "week1-notes.md / Omar Saleh",
    ].sort());
    expect(out.files.every((f) => f.team.includes("SEN3999"))).toBe(true);
  });

  it("files: other classes' files are not listed for the SEN3999 filter, and old terms stay out by default", async () => {
    const { read } = setup();
    const all = await read<Files>("teams_files");
    expect(all.files.some((f) => f.name === "old.pdf")).toBe(false);
    const old = await read<Files>("teams_files", { allTerms: true, team: "SEN2001" });
    expect(old.files.map((f) => f.name)).toEqual(["old.pdf"]);
  });

  it("files: never shows a download link to the model", async () => {
    const { read } = setup();
    expect(JSON.stringify(await read("teams_files"))).not.toContain("/dl/");
  });

  it("files: one channel failing is reported and the others still list", async () => {
    const { read } = setup({ forbid: ["c-db-gen/filesFolder"] });
    const out = await read<Files>("teams_files");
    expect(out.problems).toHaveLength(1);
    expect(out.files.some((f) => f.name === "subnetting.txt")).toBe(true);
  });
});

describe("teams_draft_message", () => {
  it("draft: a reply for the SmartFil chat is a pending draft aimed at that chat and posts nothing", async () => {
    const { call, fake } = setup();
    const result = await call("teams_draft_message", { chat: "SmartFil", message: "I'll send my part tonight." });
    if (result.kind !== "draft") throw new Error("expected a draft");
    expect(result.draft.status).toBe("pending");
    expect(result.draft.payload).toMatchObject({ target: { kind: "chat", chatId: "19:smartfil@thread.v2", label: "SmartFil" }, text: "I'll send my part tonight." });
    expect(fake.posted).toEqual([]);
  });

  it("draft: a person's name finds their one-to-one chat", async () => {
    const { call } = setup();
    const result = await call("teams_draft_message", { chat: "Selin", message: "ok" });
    if (result.kind !== "draft") throw new Error("expected a draft");
    expect(result.draft.payload).toMatchObject({ target: { chatId: "19:selin-dm@unq.gbl.spaces" } });
  });

  it("draft: a name that matches nothing is an error that tells the model to ask Majed", async () => {
    const { gateway } = setup();
    const result = await gateway.call("teams_draft_message", { chat: "Nobody", message: "x" }, fakeContext());
    expect(result).toMatchObject({ ok: false, error: { code: "tool_failed" } });
  });

  it("draft: a channel post is looked up by team and channel name", async () => {
    const { call } = setup();
    const result = await call("teams_draft_message", { team: "SEN3999", channel: "General", message: "Thank you." });
    if (result.kind !== "draft") throw new Error("expected a draft");
    expect(result.draft.payload).toMatchObject({ target: { kind: "channel", teamId: "t-sen", channelId: "c-sen-gen" } });
  });

  it("draft: asking for both a chat and a channel, or half a channel, is refused", async () => {
    const { gateway } = setup();
    for (const input of [{ chat: "SmartFil", team: "SEN3999", message: "x" }, { team: "SEN3999", message: "x" }, { message: "x" }]) {
      expect(await gateway.call("teams_draft_message", input, fakeContext()), JSON.stringify(input)).toMatchObject({ ok: false, error: { code: "invalid_input" } });
    }
  });
});

describe("sources and configuration", () => {
  it("term: the class term follows the academic year, August to July", () => {
    expect(currentTerm(new Date("2026-12-09T09:00:00Z"), "Europe/Istanbul")).toBe("26/27");
    expect(currentTerm(new Date("2027-03-01T09:00:00Z"), "Europe/Istanbul")).toBe("26/27");
    expect(currentTerm(new Date("2027-09-01T09:00:00Z"), "Europe/Istanbul")).toBe("27/28");
  });

  it("term: TEAMS_TERM overrides it", async () => {
    const { read } = setup({ env: { TEAMS_TERM: "24/25" } });
    const out = await read<Files>("teams_files");
    expect(out.files.map((f) => f.name)).toEqual(["old.pdf"]);
  });

  it("auth: the refresh token is rotated into the Keychain on each refresh", async () => {
    const fake = fakeTeams();
    const host = fake.host();
    const auth = new TeamsAuth(host);
    await auth.session();
    expect(await host.secrets.get(REFRESH_TOKEN_SECRET)).toBe("refresh-token-2");
    expect(await auth.hasScope("chat.read")).toBe(true);
  });

  it("auth: a call without a saved sign-in says Teams is not signed in", async () => {
    const fake = fakeTeams();
    const host = fake.host({}, false);
    const gateway = new ToolGateway({ packages: [createTeamsPackage(host)], store: new InMemoryDraftStore() });
    const result = await gateway.call("teams_assignments", {}, fakeContext());
    expect(result).toMatchObject({ ok: false, error: { code: "tool_failed" } });
    expect(JSON.stringify(result)).toMatch(/not signed in/i);
  });
});

describe("login", () => {
  async function login(options: FakeOptions, flags: { channelPosts: boolean; send: boolean }) {
    const fake = fakeTeams(options);
    const host = fake.host({}, false);
    const lines: string[] = [];
    const report = await runLogin({
      fetch: fake.fetch,
      secrets: host.secrets,
      app: { clientId: "client-id-1", tenantId: "tenant-id-1" },
      flags,
      print: (l) => void lines.push(l),
      sleep: async () => {},
      now: (() => {
        let t = 0;
        return () => (t += 1000);
      })(),
    });
    return { fake, host, lines, report };
  }

  it("login: saves only the refresh token, prints one line per capability and never prints a token", async () => {
    const { host, lines, report } = await login({}, { channelPosts: false, send: false });
    expect(await host.secrets.get(REFRESH_TOKEN_SECRET)).toBe("refresh-token-2");
    expect(report.chats?.status).toBe("works");
    expect(report.assignments?.status).toBe("works");
    const text = lines.join("\n");
    expect(text).toMatch(/chats\s+works/);
    expect(text).toMatch(/assignments \(calendar\)\s+works/);
    expect(text).toMatch(/channel posts\s+blocked \(scope not requested\)/);
    expect(text).not.toMatch(/refresh-token|access-token|dc-secret/);
    expect(text).toContain("ABCD1234");
  });

  it("login: the first sign-in asks for no admin-only scope and no send scope", async () => {
    const { fake } = await login({}, { channelPosts: false, send: false });
    const asked = fake.requests.find((r) => r.url.pathname.endsWith("/devicecode"))?.body ?? "";
    expect(asked).toContain("Chat.Read");
    expect(asked).not.toMatch(/ChannelMessage|EduAssignments|Send/);
  });

  it("login: --channel-posts records the admin-approval outcome with its AADSTS code, then signs in without it", async () => {
    const { host, lines, report } = await login({ adminRequired: { scope: "ChannelMessage.Read.All", code: "AADSTS90094" } }, { channelPosts: true, send: false });
    expect(report.channel_posts).toEqual({ status: "blocked", code: "needs BAU IT approval, AADSTS90094" });
    expect(report.chats?.status).toBe("works");
    expect(lines.join("\n")).toMatch(/channel posts\s+blocked \(needs BAU IT approval, AADSTS90094\)/);
    expect(JSON.parse((await host.secrets.get(CAPABILITIES_SECRET)) ?? "{}")).toMatchObject({ channel_posts: { status: "blocked" } });
  });

  it("login: --channel-posts when BAU allows it probes a channel and reports it works", async () => {
    const { report } = await login({}, { channelPosts: true, send: false });
    expect(report.channel_posts).toEqual({ status: "works" });
  });

  it("login: a Graph 403 on one capability is reported as blocked with its code, the rest still work", async () => {
    const { report } = await login({ forbid: ["/me/messages"] }, { channelPosts: false, send: false });
    expect(report.mail).toEqual({ status: "blocked", code: "HTTP 403 Forbidden" });
    expect(report.chats?.status).toBe("works");
  });

  it("login: --send asks for the send scopes and records the granted scopes", async () => {
    const { fake, host } = await login({}, { channelPosts: false, send: true });
    expect(fake.requests.find((r) => r.url.pathname.endsWith("/devicecode"))?.body).toContain("ChatMessage.Send");
    expect(await host.secrets.get(GRANTED_SCOPES_SECRET)).toContain("ChatMessage.Send");
  });
});

describe("doctor", () => {
  async function checks(host = fakeTeams().host()) {
    const pkg = createTeamsPackage(host);
    return Object.fromEntries(await Promise.all((pkg.doctor ?? []).map(async (c) => [c.name, await c.run()])));
  }

  it("doctor: while Teams has no app registration every Teams check skips, with the setup step, so doctor does not always fail", async () => {
    const results = await checks(fakeTeams({ env: { TEAMS_CLIENT_ID: "" } }).host({}, false));
    expect(results["teams: app registration"]).toMatchObject({ status: "skip", fix: expect.stringContaining("Entra") });
    expect(results["teams: sign-in"]).toMatchObject({ status: "skip" });
    expect(results["teams: what the last sign-in found"]).toMatchObject({ status: "skip" });
  });

  it("doctor: once the app is registered, a missing sign-in result is a failure again", async () => {
    const results = await checks(fakeTeams().host({}, false));
    expect(results["teams: app registration"]).toMatchObject({ status: "ok" });
    expect(results["teams: what the last sign-in found"]).toMatchObject({ status: "fail" });
  });

  it("doctor: sign-in is ok with a valid saved token and fails with the login command when none is saved", async () => {
    expect((await checks())["teams: sign-in"]).toMatchObject({ status: "ok" });
    const bare = fakeTeams().host({}, false);
    expect((await checks(bare))["teams: sign-in"]).toMatchObject({ status: "fail", fix: expect.stringContaining("login") });
  });

  it("doctor: shows what the last sign-in found, including a blocked capability", async () => {
    const host = fakeTeams().host();
    await host.secrets.set(CAPABILITIES_SECRET, JSON.stringify({ chats: { status: "works" }, assignments: { status: "works" }, channel_posts: { status: "blocked", code: "AADSTS90094" } }));
    const result = (await checks(host))["teams: what the last sign-in found"];
    expect(result?.status).toBe("ok");
    expect(result?.detail).toContain("channel posts blocked (AADSTS90094)");
    expect(result?.detail).toContain("chats ok");
  });

  it("doctor: nothing saved from a sign-in is a failure that says to run login", async () => {
    const result = (await checks())["teams: what the last sign-in found"];
    expect(result).toMatchObject({ status: "fail" });
  });
});

describe("course file sync", () => {
  it("sync: downloads PDFs and text into one folder per class and channel, skips Office files, and indexes nothing itself", async () => {
    const fake = fakeTeams();
    const host = fake.host();
    const graph = new GraphClient(host, new TeamsAuth(host));
    const dir = await mkdtemp(join(tmpdir(), "teams-files-"));
    const ctx = createContext(host, graph);
    const report = await syncCourseFiles({ files: new ChannelFiles(graph), teams: ctx.teams, fetch: host.fetch, dir });
    expect(report.downloaded).toBe(7);
    expect(report.skipped).toBe(1);
    const sen = join(dir, "(BAU) SEN3999 (1) Mini Project 26_27 (1)", "General");
    expect((await readdir(sen)).sort()).toEqual(["SEN3999 syllabus.pdf", "week1-notes.md"]);
    expect(await readFile(join(sen, "week1-notes.md"), "utf8")).toContain("file bytes");
    const again = await syncCourseFiles({ files: new ChannelFiles(graph), teams: ctx.teams, fetch: host.fetch, dir });
    expect(again.downloaded).toBe(0);
  });

  it("sync: download requests carry no bearer token, and only go to the SharePoint host", async () => {
    const fake = fakeTeams();
    const host = fake.host();
    const graph = new GraphClient(host, new TeamsAuth(host));
    const dir = await mkdtemp(join(tmpdir(), "teams-files-"));
    await syncCourseFiles({ files: new ChannelFiles(graph), teams: createContext(host, graph).teams, fetch: host.fetch, dir });
    const downloads = fake.requests.filter((r) => r.url.hostname === DOWNLOAD_HOST);
    expect(downloads.length).toBeGreaterThan(0);
    expect(downloads.every((r) => r.authorization === undefined)).toBe(true);
  });

  it("sync: a file name cannot climb out of the folder", () => {
    expect(safeSegment("../../etc/passwd")).not.toContain("/");
    expect(safeSegment("..")).not.toBe("..");
    expect(safeSegment("a\\b")).toBe("a_b");
  });
});

describe("teams_activity: time window", () => {
  it("activity: since and until keep only yesterday's posts, and win over days", async () => {
    const { read } = setup({ scopes: WITH_CHANNELS });
    const out = await read<Activity>("teams_activity", { days: 1, since: "2026-12-07T21:00:00.000Z", until: "2026-12-08T21:00:00.000Z" });
    const texts = out.items.filter((i) => i.source === "channel").map((i) => i.text).sort();
    expect(texts).toEqual(["Lab 4 is posted.", "Slides for week 14 are in the Files tab."]);
  });

  it("activity: a reversed window is refused with invalid_input instead of answering with nothing", async () => {
    const { gateway } = setup({ scopes: WITH_CHANNELS });
    const result = await gateway.call("teams_activity", { since: "2026-12-08T21:00:00.000Z", until: "2026-12-07T21:00:00.000Z" }, fakeContext());
    expect(result).toMatchObject({ ok: false, error: { code: "invalid_input" } });
  });

  it("activity: since cannot reach further back than days can (14 days)", async () => {
    const { gateway } = setup({ scopes: WITH_CHANNELS });
    const result = await gateway.call("teams_activity", { since: "2026-10-01T00:00:00.000Z" }, fakeContext());
    expect(result).toMatchObject({ ok: false, error: { code: "tool_failed" } });
    expect(JSON.stringify(result)).toContain("14 days");
  });

  it("teams_draft_message: is marked as acting on an existing conversation", () => {
    const pkg = createTeamsPackage(fakeTeams({}).host());
    const draft = pkg.tools.find((t) => t.name === "teams_draft_message");
    expect(draft?.kind === "draft" && draft.changesExisting).toBe(true);
  });
});
