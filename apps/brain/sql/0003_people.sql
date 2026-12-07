-- The people directory (docs/PLAN.md, Round 2 item 6): who "Parsa" or "my girlfriend" is,
-- and which WhatsApp chat and email belong to them. Majed edits it in the Kagu OS panel;
-- the brain reads it each turn (cached five minutes) with his own session.
--
-- NOT APPLIED YET. Apply to the Kagu OS project only with Majed's OK.
-- Same conventions as 0001 and 0002: Majed's own login only, never the service role.
-- Names, nicknames and addresses only: message text never goes in this table.

create table if not exists assistant.people (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null default auth.uid() references auth.users (id),
  -- The full name first, then nicknames and other spellings ("Parsa Mansouri", "Parsa").
  names       text[] not null check (cardinality(names) between 1 and 20),
  -- "girlfriend", "business partner", "accountant". Optional.
  relation    text check (relation is null or char_length(relation) <= 100),
  -- The WhatsApp chat name or JID, as the WhatsApp tools take it.
  whatsapp    text check (whatsapp is null or char_length(whatsapp) <= 200),
  emails      text[] not null default '{}' check (cardinality(emails) <= 10),
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

create index if not exists people_by_user on assistant.people (user_id, updated_at desc);

alter table assistant.people enable row level security;

create policy people_all_own on assistant.people
  for all to authenticated
  using (user_id = (select auth.uid()) and (select private.is_admin()))
  with check (user_id = (select auth.uid()) and (select private.is_admin()));

revoke all on assistant.people from anon, public;
grant select, insert, update, delete on assistant.people to authenticated;
