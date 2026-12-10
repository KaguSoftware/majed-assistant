/**
 * Kagu OS write tools. Each only returns a draft; the gateway runs `execute`
 * after Majed approves it. `prepare` may read Kagu OS to show the right names
 * on the approval card, but never writes.
 *
 * There is no tool for payments, invoices, contracts, secrets, profiles,
 * memberships or deleting anything: those stay manual in Kagu OS. Profiles are
 * only read, for a teammate's name and id, when a debug task is assigned to them.
 */
import { defineDraftTool, type ExecuteContext, type ToolContext } from "@assistant/mcp-server";
import { z } from "zod";
import { KaguosError, type KaguosClient } from "./client.js";
import { DateString, ProjectRef, resolveMember, resolveProject, todayInIstanbul } from "./shared.js";

export type ConnectForExecute = (ctx: ToolContext | ExecuteContext) => KaguosClient;

const Priority = z.enum(["low", "medium", "high", "urgent"]);
const TaskKind = z.enum(["fix", "feature", "audit"]);
const TaskState = z.enum(["open", "in_progress", "done"]);
const MilestoneStatus = z.enum(["planned", "in_progress", "done", "blocked"]);
const PinboardAudience = z.enum(["everyone", "admins", "work", "learn_only"]);

const Created = z.object({ id: z.string() });
const Changed = z.object({ changed: z.literal(true) });

const TaskLookup = z.object({ id: z.string(), title: z.string(), state: z.string(), assignee_id: z.string().nullable() });
const MilestoneLookup = z.object({ id: z.string(), project_id: z.string(), title: z.string(), status: z.string() });
const ProjectName = z.object({ name: z.string() });

async function findTask(client: KaguosClient, id: string): Promise<z.infer<typeof TaskLookup>> {
  const [task] = await client.select("debug_tasks", TaskLookup, { filters: [{ column: "id", op: "eq", value: id }], limit: 1 });
  if (!task) throw new KaguosError("No Kagu OS debug task has that id. Use kaguos_debug_tasks to find it.");
  return task;
}

const STATE_LABEL: Record<z.infer<typeof TaskState>, string> = { open: "Open", in_progress: "In progress", done: "Done" };

export function createWriteTools(connect: ConnectForExecute, now: () => Date) {
  // ── create_debug_task ────────────────────────────────────────────────────
  const createDebugTask = defineDraftTool({
    name: "create_debug_task",
    description:
      "Drafts a new bug or task on a project's Kagu OS debug board, optionally assigned to a teammate by name (assignTo) or to Majed (assignToMajed).",
    audience: "owner",
    privacy: "standard",
    input: z.object({
      project: ProjectRef,
      title: z.string().trim().min(3).max(200),
      description: z.string().trim().max(4000).optional(),
      priority: Priority.default("medium"),
      kind: TaskKind.default("fix"),
      dueOn: DateString.optional(),
      assignToMajed: z.boolean().default(false),
      assignTo: z
        .string()
        .trim()
        .min(2)
        .max(120)
        .optional()
        .describe("The teammate to assign it to, by name as in Kagu OS (e.g. 'Kemal'). Leave out for nobody; use assignToMajed for Majed himself."),
    }),
    payload: z.object({
      projectId: z.uuid(),
      projectName: z.string(),
      title: z.string().trim().min(3).max(200),
      description: z.string().max(4000).nullable(),
      priority: Priority,
      kind: TaskKind,
      dueOn: DateString.nullable(),
      assignToMajed: z.boolean(),
      // The teammate picked by name, looked up when the draft was made so the card shows who it is.
      // Defaults keep drafts made before this existed valid.
      assigneeId: z.uuid().nullable().default(null),
      assigneeName: z.string().max(200).nullable().default(null),
    }),
    result: Created,
    prepare: async (input, ctx) => {
      const client = connect(ctx);
      const project = await resolveProject(client, input.project);
      if (input.assignTo && input.assignToMajed) {
        throw new KaguosError("Assign the task to one person: either a teammate by name or Majed, not both.");
      }
      const assignee = input.assignTo ? await resolveMember(client, input.assignTo) : null;
      return {
        projectId: project.id,
        projectName: project.name,
        title: input.title,
        description: input.description || null,
        priority: input.priority,
        kind: input.kind,
        dueOn: input.dueOn ?? null,
        assignToMajed: input.assignToMajed,
        assigneeId: assignee?.id ?? null,
        assigneeName: assignee?.name ?? null,
      };
    },
    preview: (p) => ({
      title: `New ${p.kind} on ${p.projectName}: ${p.title}`.slice(0, 200),
      body: p.description ?? "",
      fields: [
        { label: "Project", value: p.projectName },
        { label: "Priority", value: p.priority },
        { label: "Kind", value: p.kind },
        { label: "Due", value: p.dueOn ?? "No date" },
        { label: "Assigned to", value: p.assigneeName ?? (p.assignToMajed ? "Majed" : "Nobody yet") },
      ],
    }),
    execute: async (p, ctx) => {
      const client = connect(ctx);
      const me = await client.userId();
      const id = await client.insert("debug_tasks", {
        project_id: p.projectId,
        title: p.title,
        description: p.description,
        priority: p.priority,
        kind: p.kind,
        due_on: p.dueOn,
        assignee_id: p.assigneeId ?? (p.assignToMajed ? me : null),
        created_by: me,
      });
      return { id };
    },
  });

  // ── add_debug_task_note ──────────────────────────────────────────────────
  const addDebugTaskNote = defineDraftTool({
    name: "add_debug_task_note",
    // Acts on a record or conversation a read found, so the brain stops it while that lookup was empty or unclear.
    changesExisting: true,
    description: "Drafts a note on a Kagu OS debug task. Get the task id from kaguos_debug_tasks.",
    audience: "owner",
    privacy: "standard",
    input: z.object({ taskId: z.uuid(), body: z.string().trim().min(1).max(2000) }),
    payload: z.object({ taskId: z.uuid(), taskTitle: z.string(), body: z.string().trim().min(1).max(2000) }),
    result: Created,
    prepare: async (input, ctx) => {
      const task = await findTask(connect(ctx), input.taskId);
      return { taskId: task.id, taskTitle: task.title, body: input.body };
    },
    preview: (p) => ({ title: `Note on debug task: ${p.taskTitle}`.slice(0, 200), body: p.body }),
    execute: async (p, ctx) => {
      const client = connect(ctx);
      const id = await client.insert("debug_task_notes", { task_id: p.taskId, body: p.body, created_by: await client.userId() });
      return { id };
    },
  });

  // ── set_debug_task_status ────────────────────────────────────────────────
  const setDebugTaskStatus = defineDraftTool({
    name: "set_debug_task_status",
    // Acts on a record or conversation a read found, so the brain stops it while that lookup was empty or unclear.
    changesExisting: true,
    description:
      "Drafts a state change on a Kagu OS debug task: open, in_progress or done. Kagu OS only lets a task with someone on it " +
      "change state, so an unassigned task is also assigned to Majed.",
    audience: "owner",
    privacy: "standard",
    input: z.object({ taskId: z.uuid(), state: TaskState }),
    payload: z.object({
      taskId: z.uuid(),
      taskTitle: z.string(),
      fromState: z.string(),
      state: TaskState,
      claimForMajed: z.boolean(),
    }),
    result: Changed,
    prepare: async (input, ctx) => {
      const task = await findTask(connect(ctx), input.taskId);
      if (task.state === input.state) throw new KaguosError(`That task is already ${input.state}.`);
      return {
        taskId: task.id,
        taskTitle: task.title,
        fromState: task.state,
        state: input.state,
        claimForMajed: task.assignee_id === null,
      };
    },
    preview: (p) => ({
      title: `Debug task to ${STATE_LABEL[p.state]}: ${p.taskTitle}`.slice(0, 200),
      body: `${p.fromState} → ${p.state}${p.claimForMajed ? "\nThe task has nobody on it, so it will also be assigned to Majed." : ""}`,
    }),
    execute: async (p, ctx) => {
      const client = connect(ctx);
      // Guards: the task is still in the state Majed saw, and an unassigned one is still unassigned.
      const sameState = { column: "state", op: "eq" as const, value: p.fromState };
      if (p.claimForMajed) {
        await client.update("debug_tasks", p.taskId, { state: p.state, assignee_id: await client.userId() }, [
          sameState,
          { column: "assignee_id", op: "is", value: null },
        ]);
      } else {
        await client.update("debug_tasks", p.taskId, { state: p.state }, [sameState]);
      }
      return { changed: true as const };
    },
  });

  // ── create_reminder ──────────────────────────────────────────────────────
  const createReminder = defineDraftTool({
    name: "create_reminder",
    description:
      "Drafts a Kagu OS reminder (not an Apple Calendar event). Personal reminders are Majed's own; team reminders are shared. " +
      "Kagu OS reminders have a date but no time, so put a time in the text if it matters.",
    audience: "owner",
    privacy: "standard",
    input: z.object({
      text: z.string().trim().min(1).max(300),
      dueOn: DateString.optional(),
      scope: z.enum(["personal", "team"]).default("personal"),
    }),
    payload: z.object({
      text: z.string().trim().min(1).max(300),
      dueOn: DateString.nullable(),
      scope: z.enum(["personal", "team"]),
    }),
    result: Created,
    prepare: async (input) => ({ text: input.text, dueOn: input.dueOn ?? null, scope: input.scope }),
    preview: (p) => ({
      title: `${p.scope === "team" ? "Team" : "Personal"} Kagu OS reminder${p.dueOn ? ` for ${p.dueOn}` : ""}`,
      body: p.text,
      fields: [
        { label: "Due", value: p.dueOn ?? "No date" },
        { label: "Seen by", value: p.scope === "team" ? "The whole team" : "Majed only" },
      ],
    }),
    execute: async (p, ctx) => {
      const client = connect(ctx);
      const me = await client.userId();
      const id = await client.insert("reminders", {
        scope: p.scope,
        owner_id: p.scope === "personal" ? me : null,
        text: p.text,
        due_on: p.dueOn,
        created_by: me,
      });
      return { id };
    },
  });

  // ── add_comms_note ───────────────────────────────────────────────────────
  const addCommsNote = defineDraftTool({
    name: "add_comms_note",
    description: "Drafts a note in Kagu OS comms, which the team can read.",
    audience: "owner",
    privacy: "standard",
    input: z.object({ body: z.string().trim().min(1).max(2000) }),
    payload: z.object({ body: z.string().trim().min(1).max(2000) }),
    result: Created,
    prepare: async (input) => ({ body: input.body }),
    preview: (p) => ({ title: "New Kagu OS comms note", body: p.body }),
    execute: async (p, ctx) => {
      const client = connect(ctx);
      return { id: await client.insert("comms_notes", { body: p.body, created_by: await client.userId() }) };
    },
  });

  // ── add_pinboard_note ────────────────────────────────────────────────────
  const addPinboardNote = defineDraftTool({
    name: "add_pinboard_note",
    description: "Drafts a short note (up to 280 characters) on the Kagu OS pinboard, for everyone, admins, the work team or learners.",
    audience: "owner",
    privacy: "standard",
    input: z.object({ body: z.string().trim().min(1).max(280), audience: PinboardAudience.default("everyone") }),
    payload: z.object({ body: z.string().trim().min(1).max(280), audience: PinboardAudience }),
    result: Created,
    prepare: async (input) => ({ body: input.body, audience: input.audience }),
    preview: (p) => ({
      title: `New Kagu OS pinboard note for ${p.audience === "learn_only" ? "learners" : p.audience}`,
      body: p.body,
    }),
    execute: async (p, ctx) => {
      const client = connect(ctx);
      return {
        id: await client.insert("pinboard_notes", { body: p.body, audience: p.audience, created_by: await client.userId() }),
      };
    },
  });

  // ── set_milestone_status ─────────────────────────────────────────────────
  const setMilestoneStatus = defineDraftTool({
    name: "set_milestone_status",
    // Acts on a record or conversation a read found, so the brain stops it while that lookup was empty or unclear.
    changesExisting: true,
    description:
      "Drafts a status change on a project milestone in Kagu OS: planned, in_progress, done or blocked. " +
      "Get the milestone id from kaguos_project_detail.",
    audience: "owner",
    privacy: "standard",
    input: z.object({ milestoneId: z.uuid(), status: MilestoneStatus }),
    payload: z.object({
      milestoneId: z.uuid(),
      projectId: z.uuid(),
      projectName: z.string(),
      milestoneTitle: z.string(),
      fromStatus: z.string(),
      status: MilestoneStatus,
    }),
    result: Changed,
    prepare: async (input, ctx) => {
      const client = connect(ctx);
      const [milestone] = await client.select("project_milestones", MilestoneLookup, {
        filters: [{ column: "id", op: "eq", value: input.milestoneId }],
        limit: 1,
      });
      if (!milestone) throw new KaguosError("No Kagu OS milestone has that id. Use kaguos_project_detail to find it.");
      if (milestone.status === input.status) throw new KaguosError(`That milestone is already ${input.status}.`);
      const [project] = await client.select("projects", ProjectName, {
        filters: [{ column: "id", op: "eq", value: milestone.project_id }],
        limit: 1,
      });
      return {
        milestoneId: milestone.id,
        projectId: milestone.project_id,
        projectName: project?.name ?? "Unknown project",
        milestoneTitle: milestone.title,
        fromStatus: milestone.status,
        status: input.status,
      };
    },
    preview: (p) => ({
      title: `${p.projectName}: milestone "${p.milestoneTitle}" to ${p.status}`.slice(0, 200),
      body: `${p.fromStatus} → ${p.status}`,
    }),
    execute: async (p, ctx) => {
      // Same as Kagu OS's own form: a done milestone gets today's date, any other status clears it.
      await connect(ctx).update(
        "project_milestones",
        p.milestoneId,
        { status: p.status, done_on: p.status === "done" ? todayInIstanbul(now()) : null },
        [{ column: "project_id", op: "eq", value: p.projectId }],
      );
      return { changed: true as const };
    },
  });

  return [
    createDebugTask,
    addDebugTaskNote,
    setDebugTaskStatus,
    createReminder,
    addCommsNote,
    addPinboardNote,
    setMilestoneStatus,
  ];
}
