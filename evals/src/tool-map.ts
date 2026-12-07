/**
 * The eval cases name tools the way docs/PLAN.md does ("list_events"). The packages register them
 * with a package prefix ("calendar_list_events"). This is the one place that connects the two.
 * tests/tool-map.test.ts fails if a name here is not registered by a real package.
 */
import type { ToolName } from "./schema.ts";

/** Case name to registered name. Names that are the same in both are listed too, so nothing is implicit. */
export const REGISTERED_NAME: Record<ToolName, string> = {
  list_events: "calendar_list_events",
  find_free_slots: "calendar_find_free_slots",
  search_mail: "gmail_search_mail",
  read_thread: "gmail_read_thread",
  search_notes: "memory_search_notes",
  web_search: "web_search",
  web_fetch: "web_fetch",
  kaguos_projects: "kaguos_projects",
  kaguos_project_detail: "kaguos_project_detail",
  kaguos_debug_tasks: "kaguos_debug_tasks",
  kaguos_sprints: "kaguos_sprints",
  kaguos_reminders: "kaguos_reminders",
  kaguos_search: "kaguos_search",
  list_issues: "list_issues",
  list_prs: "list_prs",
  repo_summary: "repo_summary",
  teams_activity: "teams_activity",
  teams_assignments: "teams_assignments",
  teams_files: "teams_files",
  whatsapp_unread: "whatsapp_unread",
  whatsapp_chat: "whatsapp_chat",
  whatsapp_search: "whatsapp_search",
  code_task_status: "code_task_status",
  code_task_result: "code_task_result",
  draft_event: "calendar_draft_event",
  delete_events: "calendar_draft_delete_events",
  update_event: "calendar_draft_update_event",
  draft_reply: "gmail_draft_reply",
  create_debug_task: "create_debug_task",
  add_debug_task_note: "add_debug_task_note",
  set_debug_task_status: "set_debug_task_status",
  create_reminder: "create_reminder",
  add_comms_note: "add_comms_note",
  add_pinboard_note: "add_pinboard_note",
  set_milestone_status: "set_milestone_status",
  teams_draft_message: "teams_draft_message",
  whatsapp_draft: "whatsapp_draft",
  code_task_start: "code_task_start",
  code_task_stop: "code_task_stop",
};

export const registeredName = (tool: ToolName): string => REGISTERED_NAME[tool];
