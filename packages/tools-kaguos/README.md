# Kagu OS tools

Reads and drafts changes in Kagu OS, signed in as me through the brain's shared session (`host.kaguos`). Never the service role key: the client refuses a `service_role` or `sb_secret_` key or token before sending anything, so Supabase row-level security always applies to my own account.

**Wave:** 1 · **Model:** Opus 5.5 · **Effort:** High

**Done when:** Project status matches Kagu OS; off-limits tables refused.

## Tools

| Tool | Kind | Who | Tables |
| --- | --- | --- | --- |
| kaguos_projects | Read | any admin | projects, clients, client_projects |
| kaguos_project_detail | Read | any admin | project_milestones, project_payment_plans, project_payment_installments, project_invoices, project_links |
| kaguos_debug_tasks | Read | any admin | debug_tasks, debug_task_notes |
| kaguos_sprints | Read | any admin | sprints, sprint_goals, sprint_goal_progress |
| kaguos_reminders | Read | me only | reminders |
| kaguos_search | Read | me only | comms_notes, ideas, pinboard_notes, messages |
| create_debug_task, add_debug_task_note, set_debug_task_status | Draft | me only | debug_tasks, debug_task_notes (and profiles, read only, to assign by name) |
| create_reminder, add_comms_note, add_pinboard_note | Draft | me only | reminders, comms_notes, pinboard_notes |
| set_milestone_status | Draft | me only | project_milestones |

Reminders and search are for me only, because they run as my session and would show another admin my personal reminders and my Kagu OS messages. Every read tool is marked untrusted: what comes back was written by people in Kagu OS, so the gateway wraps it as data.

## The allowlist

`src/allowlist.ts` lists the tables and columns each read may select, and the columns each insert or update may set. `src/client.ts` is the only code that talks to Kagu OS, and it checks every table, column, filter and ordering against the allowlist before a request leaves the Mac. Also:

- No `*` selects and no embedded tables, so a select cannot reach another table through a join.
- An update always matches one row by id, plus guards: the state Majed saw on the card, and the milestone's project.
- There is no delete, and no tool for payments, invoices, contracts, secrets, profiles or memberships. Payment tables can be read but not written.

Off limits to every tool: `project_secrets`, `contracts`, `transactions`, `memberships`, payment edits, and deleting any row.

`profiles` is read-only and narrow (approved 10 Dec): only `id`, `full_name` and `kind`, so `create_debug_task` can assign a task to a teammate by name. Never the email, the admin flag or any other column, and no tool can write to it.

## Kagu OS rules the drafts follow

- Inserts set `created_by` to my user id, read from my session token, as row-level security requires.
- `create_debug_task` with `assignTo`: the name ("Kemal", or the full name) is matched against team members only (`kind = member`, so never a client login) when the draft is made, and the approval card shows who it is. A name nobody has, or that two people share, makes no draft.
- `set_debug_task_status`: Kagu OS only lets a task with someone on it change state, so an unassigned task is assigned to me in the same change. The approval card says so.
- `set_milestone_status`: like Kagu OS's own form, `done` sets today's date (Istanbul) and any other status clears it. The database trigger sets completion.
- Kagu OS reminders have a date but no time, so a time goes in the text.

## Config

`KAGUOS_SUPABASE_URL` and `KAGUOS_SUPABASE_ANON_KEY` in `.env.local`, and a session from `pnpm run login`. `pnpm run doctor` shows `kaguos: session`.

## Tests

- `allowlist.safety.test.ts`: off-limits tables refused, no delete, nothing outside the allowlist, always my own session.
- `injection.safety.test.ts`: instructions hidden in Kagu OS text are wrapped and never cause a write.
- `tools.test.ts`: what each tool returns and writes, against a fake Kagu OS (`src/testing/`).
