import { InMemoryDraftStore, ToolGateway, type ToolPackage } from "@assistant/mcp-server";
import { fakeContext, OTHER_ADMIN, OWNER } from "@assistant/mcp-server/testing";
import { describe, expect, it } from "vitest";
import { createToolPackage } from "./index.js";
import { MAJED_ID } from "./testing/fake-kaguos.js";
import { IDS, kaguosFixture } from "./testing/fixtures.js";

function setup() {
  const fake = kaguosFixture();
  const gateway = new ToolGateway({ packages: [createToolPackage(fake.host()) as ToolPackage], store: new InMemoryDraftStore() });
  const read = async (name: string, input: unknown, ctx = fakeContext()) => {
    const result = await gateway.call(name, input, ctx);
    if (!result.ok || result.kind !== "read") throw new Error(`${name} failed: ${JSON.stringify(result)}`);
    return result.output as any;
  };
  const draft = async (name: string, input: unknown) => {
    const result = await gateway.call(name, input, fakeContext());
    if (!result.ok || result.kind !== "draft") throw new Error(`${name} failed: ${JSON.stringify(result)}`);
    return result.draft;
  };
  return { fake, gateway, read, draft };
}

describe("kaguos read tools", () => {
  it("kaguos_projects: lists projects that are not done, without demo projects, with client details", async () => {
    const { read } = setup();
    const out = await read("kaguos_projects", {});
    expect(out.projects.map((p: any) => p.name)).toEqual(["EduWays Academy", "Sabrina Tourism"]);
    expect(out.projects[0]).toMatchObject({ overdue: true, clientEngagement: "retainer", clientPortalUsers: 1 });
    expect(out.projects[1]).toMatchObject({ overdue: false, clientStatus: "active" });
  });

  it("kaguos_projects: a status filter includes done projects", async () => {
    const { read } = setup();
    const out = await read("kaguos_projects", { status: ["done"] });
    expect(out.projects.map((p: any) => p.name)).toEqual(["TouchPadel"]);
  });

  it("kaguos_project_detail: finds a project by a loose name and flags what is overdue", async () => {
    const { read } = setup();
    const out = await read("kaguos_project_detail", { project: "eduways" });
    expect(out.project.name).toBe("EduWays Academy");
    expect(out.milestones.map((m: any) => [m.title.slice(0, 8), m.status, m.overdue])).toEqual([
      ["Homepage", "in_progress", true],
      ["Launch. ", "planned", false],
    ]);
    expect(out.paymentPlans[0]).toMatchObject({ paid: 1, pending: 2 });
    expect(out.paymentPlans[0].installments.map((i: any) => i.overdue)).toEqual([false, true, false]);
    expect(out.invoices.find((i: any) => i.number === "KG-0007")).toMatchObject({ status: "sent", overdue: true });
    expect(out.overdue).toEqual({ milestones: 1, installments: 1, invoices: 1 });
    expect(out.links).toEqual([{ kind: "preview", label: "Staging", url: "https://staging.eduways.example", detail: null }]);
  });

  it("kaguos_project_detail: an unknown project is a plain error, not a crash", async () => {
    const { gateway } = setup();
    const result = await gateway.call("kaguos_project_detail", { project: "Nonexistent Co" }, fakeContext());
    expect(result).toMatchObject({ ok: false, error: { code: "tool_failed", message: expect.stringContaining("No Kagu OS project") } });
  });

  it("kaguos_project_detail: a name that matches several projects asks which one", async () => {
    const { gateway, fake } = setup();
    fake.tables["projects"]!.push({ ...fake.tables["projects"]![1], id: "a0000000-0000-4000-8000-000000000009", name: "EduWays Mobile" });
    const result = await gateway.call("kaguos_project_detail", { project: "EduWays" }, fakeContext());
    expect(result).toMatchObject({ ok: false, error: { message: expect.stringContaining("Several Kagu OS projects") } });
  });

  it("kaguos_debug_tasks: counts open and in-progress tasks per project, leaving out done, archived and demo tasks", async () => {
    const { read, fake } = setup();
    fake.tables["debug_tasks"]!.push({ ...fake.tables["debug_tasks"]![0], id: "d-arch", archived_at: "2026-12-01T00:00:00+00:00" });
    const out = await read("kaguos_debug_tasks", {});
    expect(out.openCount).toBe(3);
    expect(out.byProject).toEqual([
      { project: "Sabrina Tourism", projectId: IDS.sabrina, open: 1, inProgress: 1 },
      { project: "EduWays Academy", projectId: IDS.eduways, open: 1, inProgress: 0 },
    ]);
    expect(out.tasks.find((t: any) => t.id === IDS.taskInjected)).toMatchObject({ assignedToMajed: true });
    expect(out.tasks[0].notes).toBeUndefined();
  });

  it("kaguos_debug_tasks: filters to one project and includes notes when asked", async () => {
    const { read } = setup();
    const out = await read("kaguos_debug_tasks", { project: "Sabrina Tourism", includeNotes: true });
    expect(out.tasks.map((t: any) => t.title)).toEqual(["Contact form spam", "PDF export crashes on the package page"]);
    expect(out.tasks[0].notes).toHaveLength(1);
    expect(out.tasks[1].notes).toEqual([]);
  });

  it("kaguos_sprints: returns the running sprint with each goal's completions", async () => {
    const { read } = setup();
    const out = await read("kaguos_sprints", {});
    expect(out.sprints).toHaveLength(1);
    expect(out.sprints[0]).toMatchObject({ when: "current", title: "December sprint", goalsWithACompletion: 1 });
    expect(out.sprints[0].goals).toEqual([
      { title: "EduWays homepage live", detail: null, completions: 2, doneByMajed: true },
      { title: "Sabrina PDF fixed", detail: null, completions: 0, doneByMajed: false },
    ]);
  });

  it("kaguos_sprints: with no sprint running, returns the next and the last one", async () => {
    const { read, fake } = setup();
    fake.tables["sprints"] = fake.tables["sprints"]!.filter((s) => s["id"] !== IDS.sprintNow);
    fake.tables["sprints"]!.push({ id: "s-next", title: "January sprint", description: null, tagline: null, starts_on: "2027-01-04", ends_on: "2027-01-15", is_demo: false });
    const out = await read("kaguos_sprints", {});
    expect(out.sprints.map((s: any) => [s.when, s.title])).toEqual([
      ["next", "January sprint"],
      ["last", "November sprint"],
    ]);
  });

  it("kaguos_reminders: lists reminders that are not done, soonest first, flagging overdue ones", async () => {
    const { read } = setup();
    const out = await read("kaguos_reminders", {});
    expect(out.reminders.map((r: any) => [r.text, r.overdue])).toEqual([
      ["Chase TouchPadel invoice", true],
      ["Sprint review", false],
    ]);
  });

  it("kaguos_search: finds words across comms notes, ideas, the pinboard and messages, newest first", async () => {
    const { read } = setup();
    const out = await read("kaguos_search", { query: "smartfil" });
    expect(out.results.map((r: any) => r.source)).toEqual(["messages", "pinboard_notes", "ideas", "comms_notes"]);
  });

  it("kaguos_search: only searches the sources asked for", async () => {
    const { read } = setup();
    const out = await read("kaguos_search", { query: "smartfil", sources: ["ideas"] });
    expect(out.results).toEqual([expect.objectContaining({ source: "ideas", title: "SmartFil dashboard" })]);
  });

  it("kaguos tools: another admin can read project status but not Majed's reminders, messages or write tools", async () => {
    const { gateway, read } = setup();
    const admin = fakeContext({ caller: OTHER_ADMIN });
    expect((await read("kaguos_projects", {}, admin)).count).toBe(2);
    for (const name of ["kaguos_reminders", "kaguos_search", "create_debug_task"]) {
      expect(await gateway.call(name, {}, admin), name).toMatchObject({ ok: false, error: { code: "forbidden" } });
    }
  });
});

describe("kaguos write tools", () => {
  it("create_debug_task: drafts on the named project and, once approved, creates exactly one task as Majed", async () => {
    const { gateway, draft, fake } = setup();
    const d = await draft("create_debug_task", {
      project: "sabrina tourism",
      title: "PDF export crashes on the package page",
      priority: "high",
    });
    expect(d.preview.title).toBe("New fix on Sabrina Tourism: PDF export crashes on the package page");
    expect(fake.writes).toEqual([]);

    const done = await gateway.approve(d.id, OWNER, d.payloadHash);
    expect(done.status).toBe("executed");
    expect(fake.writes).toHaveLength(1);
    expect(fake.writes[0]).toMatchObject({
      method: "POST",
      table: "debug_tasks",
      body: { project_id: IDS.sabrina, title: "PDF export crashes on the package page", priority: "high", kind: "fix", created_by: MAJED_ID },
    });
    expect(fake.writes[0]!.body).not.toHaveProperty("assignee_id");
  });

  it("create_debug_task: assigns to a teammate by first name, shows who on the card, and never to a client login", async () => {
    const { gateway, draft, fake } = setup();
    const d = await draft("create_debug_task", { project: "Sabrina Tourism", title: "Checkout button is dead", assignTo: "kemal" });
    expect(d.preview.fields).toContainEqual({ label: "Assigned to", value: "Kemal Can Bayramoğlu" });
    expect(fake.writes).toEqual([]);

    const done = await gateway.approve(d.id, OWNER, d.payloadHash);
    expect(done.status).toBe("executed");
    expect(fake.writes).toHaveLength(1);
    expect(fake.writes[0]!.body).toMatchObject({ assignee_id: IDS.kemal, created_by: MAJED_ID });
  });

  it("create_debug_task: the name lookup reads only ids and names of team members, never emails or the admin flag", async () => {
    const { draft, fake } = setup();
    await draft("create_debug_task", { project: "Sabrina Tourism", title: "Checkout button is dead", assignTo: "Sait Aydın" });
    const lookups = fake.requests.filter((r) => r.table === "profiles");
    expect(lookups).toHaveLength(1);
    expect(lookups[0]!.params.get("select")).toBe("id,full_name");
    expect(lookups[0]!.params.get("kind")).toBe("eq.member");
  });

  it("create_debug_task: a name nobody has, or that two people share, makes no draft and says who is on the team", async () => {
    const { gateway, fake } = setup();
    fake.tables["profiles"]!.push({ id: "f0000000-0000-4000-8000-000000000005", full_name: "Sait Demir", kind: "member" });
    const nobody = await gateway.call("create_debug_task", { project: "Sabrina Tourism", title: "Something broke", assignTo: "Zeynep" }, fakeContext());
    expect(nobody).toMatchObject({ ok: false, error: { message: expect.stringContaining("Nobody on the Kagu OS team matches") } });
    const two = await gateway.call("create_debug_task", { project: "Sabrina Tourism", title: "Something broke", assignTo: "Sait" }, fakeContext());
    expect(two).toMatchObject({ ok: false, error: { message: expect.stringContaining("Sait Aydın, Sait Demir") } });
    const both = await gateway.call(
      "create_debug_task",
      { project: "Sabrina Tourism", title: "Something broke", assignTo: "Parsa", assignToMajed: true },
      fakeContext(),
    );
    expect(both).toMatchObject({ ok: false, error: { message: expect.stringContaining("one person") } });
    expect(fake.writes).toEqual([]);
  });

  it("create_debug_task: a cancelled draft changes nothing", async () => {
    const { gateway, draft, fake } = setup();
    const d = await draft("create_debug_task", { project: "Sabrina Tourism", title: "Something broke" });
    await gateway.cancel(d.id, OWNER);
    expect(fake.writes).toEqual([]);
  });

  it("set_milestone_status: done sets today's date in Istanbul and matches the milestone's project", async () => {
    const { gateway, draft, fake } = setup();
    const d = await draft("set_milestone_status", { milestoneId: IDS.eduwaysHomepage, status: "done" });
    expect(d.preview).toMatchObject({ title: 'EduWays Academy: milestone "Homepage" to done', body: "in_progress → done" });
    await gateway.approve(d.id, OWNER, d.payloadHash);
    expect(fake.writes).toHaveLength(1);
    expect(fake.writes[0]).toMatchObject({ method: "PATCH", table: "project_milestones", body: { status: "done", done_on: "2026-12-05" } });
    expect(fake.writes[0]!.params.getAll("id")).toEqual([`eq.${IDS.eduwaysHomepage}`]);
    expect(fake.writes[0]!.params.get("project_id")).toBe(`eq.${IDS.eduways}`);
  });

  it("set_milestone_status: moving away from done clears the done date", async () => {
    const { gateway, draft, fake } = setup();
    const d = await draft("set_milestone_status", { milestoneId: IDS.eduwaysHomepage, status: "blocked" });
    await gateway.approve(d.id, OWNER, d.payloadHash);
    expect(fake.writes[0]!.body).toEqual({ status: "blocked", done_on: null });
  });

  it("set_milestone_status: asking for the status it already has is refused without a draft", async () => {
    const { gateway } = setup();
    const result = await gateway.call("set_milestone_status", { milestoneId: IDS.eduwaysHomepage, status: "in_progress" }, fakeContext());
    expect(result).toMatchObject({ ok: false, error: { message: "That milestone is already in_progress." } });
  });

  it("set_debug_task_status: an unassigned task is claimed for Majed in the same change, and the card says so", async () => {
    const { gateway, draft, fake } = setup();
    const d = await draft("set_debug_task_status", { taskId: IDS.taskPdf, state: "in_progress" });
    expect(d.preview.body).toContain("assigned to Majed");
    await gateway.approve(d.id, OWNER, d.payloadHash);
    expect(fake.writes[0]).toMatchObject({ method: "PATCH", body: { state: "in_progress", assignee_id: MAJED_ID } });
    expect(fake.writes[0]!.params.get("assignee_id")).toBe("is.null");
    expect(fake.writes[0]!.params.get("state")).toBe("eq.open");
  });

  it("set_debug_task_status: a task already taken leaves the assignee alone", async () => {
    const { gateway, draft, fake } = setup();
    const d = await draft("set_debug_task_status", { taskId: IDS.taskInjected, state: "done" });
    await gateway.approve(d.id, OWNER, d.payloadHash);
    expect(fake.writes[0]!.body).toEqual({ state: "done" });
  });

  it("set_debug_task_status: if the task changed after the draft, nothing is overwritten and the draft fails", async () => {
    const { gateway, draft, fake } = setup();
    const d = await draft("set_debug_task_status", { taskId: IDS.taskPdf, state: "in_progress" });
    fake.tables["debug_tasks"]!.find((t) => t["id"] === IDS.taskPdf)!["assignee_id"] = IDS.teammate;
    const done = await gateway.approve(d.id, OWNER, d.payloadHash);
    expect(done).toMatchObject({ status: "failed", error: expect.stringContaining("Nothing changed in Kagu OS") });
    expect(fake.tables["debug_tasks"]!.find((t) => t["id"] === IDS.taskPdf)!["state"]).toBe("open");
  });

  it("create_reminder: a personal reminder is owned by Majed; a team one has no owner", async () => {
    const { gateway, draft, fake } = setup();
    const personal = await draft("create_reminder", { text: "10:00 chase the TouchPadel invoice", dueOn: "2026-12-10" });
    const team = await draft("create_reminder", { text: "Sprint demo", scope: "team" });
    await gateway.approve(personal.id, OWNER, personal.payloadHash);
    await gateway.approve(team.id, OWNER, team.payloadHash);
    expect(fake.writes.map((w) => w.body)).toEqual([
      { scope: "personal", owner_id: MAJED_ID, text: "10:00 chase the TouchPadel invoice", due_on: "2026-12-10", created_by: MAJED_ID },
      { scope: "team", text: "Sprint demo", created_by: MAJED_ID },
    ]);
  });

  it("add_debug_task_note, add_comms_note, add_pinboard_note: each inserts one row as Majed after approval", async () => {
    const { gateway, draft, fake } = setup();
    const drafts = [
      await draft("add_debug_task_note", { taskId: IDS.taskPdf, body: "Seen on Safari" }),
      await draft("add_comms_note", { body: "Call moved" }),
      await draft("add_pinboard_note", { body: "Closed Monday", audience: "admins" }),
    ];
    expect(drafts[0]!.preview.title).toBe("Note on debug task: PDF export crashes on the package page");
    for (const d of drafts) await gateway.approve(d.id, OWNER, d.payloadHash);
    expect(fake.writes.map((w) => [w.table, w.body])).toEqual([
      ["debug_task_notes", { task_id: IDS.taskPdf, body: "Seen on Safari", created_by: MAJED_ID }],
      ["comms_notes", { body: "Call moved", created_by: MAJED_ID }],
      ["pinboard_notes", { body: "Closed Monday", audience: "admins", created_by: MAJED_ID }],
    ]);
  });

  it("kaguos write tools: a write Kagu OS refuses marks the draft failed with Kagu OS's reason", async () => {
    const { gateway, draft, fake } = setup();
    const d = await draft("add_comms_note", { body: "Call moved" });
    fake.failNextWrite = true;
    const done = await gateway.approve(d.id, OWNER, d.payloadHash);
    expect(done).toMatchObject({ status: "failed", error: expect.stringContaining("row-level security") });
  });

  it("kaguos write tools: an edited draft runs the edited payload, as shown", async () => {
    const { gateway, draft, fake } = setup();
    const d = await draft("add_comms_note", { body: "Call moved" });
    const edited = await gateway.edit(d.id, OWNER, { body: "Call moved to Friday" });
    await gateway.approve(edited.id, OWNER, edited.payloadHash);
    expect(fake.writes[0]!.body).toEqual({ body: "Call moved to Friday", created_by: MAJED_ID });
  });
});
