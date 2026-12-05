-- The assistant schema and its log table, for the Kagu OS Supabase project.
--
-- APPLIED to the KaguOs project (ibbfptujwtbfwdefllgz) on 2026-12-05 with Majed's OK,
-- as migration version 20261205122753 "assistant_schema".
-- "assistant" must also be in the project's exposed schemas
-- (Settings -> API -> Exposed schemas) so PostgREST can reach it.
--
-- What goes in this table is decided by apps/brain/src/cloud-log.ts:
-- rows from private turns carry no text, and tool inputs, tool outputs and
-- draft payloads are never sent at all. The full records stay in the local
-- SQLite file on Majed's Mac; `local_ref` points at them.

create schema if not exists assistant;

-- Phase 1 asks for pgvector to be on. The memory lane creates the vector tables.
create extension if not exists vector with schema extensions;

create table if not exists assistant.log (
  id              uuid primary key,
  created_at      timestamptz not null,
  received_at     timestamptz not null default now(),
  -- The session that wrote the row: always Majed's own login, never the service role.
  user_id         uuid not null default auth.uid() references auth.users (id),
  -- Who asked: Majed, or another admin using the panel.
  actor_id        uuid not null,
  conversation_id uuid,
  turn_id         uuid,
  kind            text not null check (kind in (
                    'request', 'answer', 'tool_call',
                    'draft_created', 'draft_edited', 'draft_approved', 'draft_executed',
                    'draft_failed', 'draft_cancelled', 'draft_expired',
                    'feedback', 'claude_run')),
  model           text check (model in ('qwen', 'claude')),
  tool            text,
  private         boolean not null,
  text            text,
  meta            jsonb not null default '{}'::jsonb,
  local_ref       text not null,
  -- The same rule the brain enforces, enforced again here.
  constraint private_rows_carry_no_text check (not private or text is null)
);

create index if not exists log_by_time on assistant.log (created_at desc);
create index if not exists log_by_turn on assistant.log (turn_id);
create index if not exists log_by_kind on assistant.log (kind, created_at desc);

alter table assistant.log enable row level security;

-- Only an admin can write, and only rows owned by their own login.
create policy log_insert_own on assistant.log
  for insert to authenticated
  with check (user_id = (select auth.uid()) and (select private.is_admin()));

-- The log is locked to the login that wrote it: Majed reads his own rows.
create policy log_select_own on assistant.log
  for select to authenticated
  using (user_id = (select auth.uid()));

-- Append-only: no update or delete policy, and no grant for them either.
revoke all on schema assistant from anon, public;
revoke all on assistant.log from anon, public;
grant usage on schema assistant to authenticated;
grant select, insert on assistant.log to authenticated;
