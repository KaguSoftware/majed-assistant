/**
 * The server-side allowlist: the only Kagu OS tables and columns any tool may
 * touch, and how. `KaguosClient` checks every request against it before it
 * leaves this Mac, on top of Supabase row-level security for Majed's account.
 *
 * Changing this file widens what the assistant can reach in Kagu OS. Keep it
 * in step with "Kagu OS tools" in docs/PLAN.md.
 */

/**
 * Off limits to every tool, for reading and writing. Changes to these stay
 * manual in Kagu OS. Listed so a request naming one is refused by name, even
 * if someone later adds it to READ or WRITE by mistake.
 */
export const OFF_LIMITS_TABLES = ["project_secrets", "contracts", "transactions", "memberships"] as const;

/** Columns each table may be read through. Never `*`. */
export const READ_COLUMNS = {
  projects: ["id", "name", "client", "status", "due_on", "repo_url", "prod_url", "sector", "type", "is_demo", "updated_at"],
  clients: ["id", "name", "status", "engagement_kind", "is_demo"],
  client_projects: ["project_id"],
  project_milestones: [
    "id",
    "project_id",
    "parent_id",
    "title",
    "status",
    "target_on",
    "done_on",
    "completion",
    "weight",
    "sort",
  ],
  project_payment_plans: [
    "id",
    "project_id",
    "title",
    "kind",
    "currency",
    "amount_each",
    "cadence",
    "starts_on",
    "ends_on",
    "status",
  ],
  project_payment_installments: ["id", "plan_id", "project_id", "seq", "label", "amount", "due_on", "status", "paid_on"],
  project_invoices: [
    "id",
    "project_id",
    "number",
    "title",
    "amount",
    "currency",
    "issued_on",
    "due_on",
    "status",
    "paid_on",
  ],
  project_links: ["id", "project_id", "kind", "label", "url", "detail", "sort"],
  debug_tasks: [
    "id",
    "project_id",
    "title",
    "description",
    "state",
    "priority",
    "kind",
    "assignee_id",
    "due_on",
    "created_at",
    "archived_at",
    "is_demo",
  ],
  debug_task_notes: ["id", "task_id", "body", "created_at", "is_demo"],
  sprints: ["id", "title", "description", "tagline", "starts_on", "ends_on", "is_demo"],
  sprint_goals: ["id", "sprint_id", "title", "detail", "sort_order", "is_demo"],
  sprint_goal_progress: ["goal_id", "user_id"],
  reminders: ["id", "scope", "owner_id", "text", "done", "due_on", "created_at"],
  comms_notes: ["id", "body", "created_at", "is_demo"],
  ideas: ["id", "title", "body", "status", "created_at", "is_demo"],
  pinboard_notes: ["id", "body", "created_at"],
  messages: ["id", "body", "sender_id", "recipient_id", "created_at"],
  // Approved 10 Dec, only so a debug task can be assigned to a teammate by name: who the team members are
  // (`kind` tells a teammate from a client login). Never the email, the admin flag or anything else, and
  // never written: profiles is absent from WRITE_COLUMNS, and a safety test holds both.
  profiles: ["id", "full_name", "kind"],
} as const satisfies Record<string, readonly string[]>;

/**
 * What each write may set. Inserts list the columns a new row may carry;
 * updates list the columns a change may touch, and always match one row by id.
 * Payment tables, invoices and every off-limits table are absent: no tool
 * can change them. No table allows delete, and the client has no delete.
 */
export const WRITE_COLUMNS = {
  debug_tasks: {
    insert: ["title", "description", "priority", "kind", "project_id", "due_on", "assignee_id", "created_by"],
    update: ["state", "assignee_id"],
  },
  debug_task_notes: { insert: ["task_id", "body", "created_by"], update: [] },
  reminders: { insert: ["scope", "owner_id", "text", "due_on", "created_by"], update: [] },
  comms_notes: { insert: ["body", "created_by"], update: [] },
  pinboard_notes: { insert: ["body", "audience", "created_by"], update: [] },
  project_milestones: { insert: [], update: ["status", "done_on"] },
} as const satisfies Record<string, { insert: readonly string[]; update: readonly string[] }>;

export type ReadTable = keyof typeof READ_COLUMNS;
export type WriteTable = keyof typeof WRITE_COLUMNS;
export type Column<T extends ReadTable> = (typeof READ_COLUMNS)[T][number];

export class OffLimitsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OffLimitsError";
  }
}

const OFF_LIMITS = new Set<string>(OFF_LIMITS_TABLES);

function offLimitsMessage(table: string): string {
  return `"${table}" is off limits to the assistant. Changes there stay manual in Kagu OS.`;
}

/** Throws unless every column may be read from the table. */
export function assertReadable(table: string, columns: readonly string[]): void {
  if (OFF_LIMITS.has(table)) throw new OffLimitsError(offLimitsMessage(table));
  const allowed: readonly string[] | undefined = (READ_COLUMNS as Record<string, readonly string[]>)[table];
  if (!allowed) throw new OffLimitsError(`"${table}" is not on the assistant's Kagu OS allowlist.`);
  for (const column of columns) {
    if (!allowed.includes(column)) {
      throw new OffLimitsError(`Column "${column}" of "${table}" is not on the assistant's Kagu OS allowlist.`);
    }
  }
}

/** Throws unless the write may set every column. */
export function assertWritable(table: string, op: "insert" | "update", columns: readonly string[]): void {
  if (OFF_LIMITS.has(table)) throw new OffLimitsError(offLimitsMessage(table));
  const rules = (WRITE_COLUMNS as Record<string, { insert: readonly string[]; update: readonly string[] }>)[table];
  if (!rules) throw new OffLimitsError(`The assistant may not change "${table}". Changes there stay manual in Kagu OS.`);
  const allowed = rules[op];
  if (allowed.length === 0) throw new OffLimitsError(`The assistant may not ${op} rows in "${table}".`);
  if (columns.length === 0) throw new OffLimitsError(`An ${op} on "${table}" must set at least one column.`);
  for (const column of columns) {
    if (!allowed.includes(column)) {
      throw new OffLimitsError(`The assistant may not set "${column}" on "${table}".`);
    }
  }
}
