-- Memory lane: the vector table and the hybrid search function.
-- Applied to the Kagu OS Supabase project (KaguOs) on 2026-12-05 as migration "assistant_note_chunks", with Majed's OK.
-- Same conventions as 0001: Majed's own login only, no service role.

create table if not exists assistant.note_chunks (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null default auth.uid() references auth.users (id),
  kind         text not null check (kind in ('apple_notes', 'course_file', 'repo_readme')),
  source_id    text not null,
  title        text not null,
  url          text,
  chunk_index  integer not null check (chunk_index >= 0),
  content      text not null,
  source_hash  text not null,
  embedding    extensions.vector(1024) not null,
  -- 'simple' keeps English, Arabic and Turkish words unstemmed and unfiltered.
  fts          tsvector generated always as (to_tsvector('simple', title || ' ' || content)) stored,
  indexed_at   timestamptz not null default now(),
  unique (user_id, kind, source_id, chunk_index)
);

create index if not exists note_chunks_fts on assistant.note_chunks using gin (fts);
create index if not exists note_chunks_embedding on assistant.note_chunks
  using hnsw (embedding extensions.vector_cosine_ops);
create index if not exists note_chunks_source on assistant.note_chunks (user_id, kind, source_id);

alter table assistant.note_chunks enable row level security;

create policy note_chunks_all_own on assistant.note_chunks
  for all to authenticated
  using (user_id = (select auth.uid()) and (select private.is_admin()))
  with check (user_id = (select auth.uid()) and (select private.is_admin()));

revoke all on assistant.note_chunks from anon, public;
grant select, insert, update, delete on assistant.note_chunks to authenticated;

-- Hybrid search: a vector list and a full-text list, merged with reciprocal
-- rank fusion at k = 60. SECURITY INVOKER, so row-level security still applies.
create or replace function assistant.search_note_chunks(
  query_embedding extensions.vector(1024),
  query_terms     text[],
  match_count     integer default 8,
  kinds           text[] default null,
  rrf_k           integer default 60,
  min_similarity  double precision default 0.3
)
returns table (
  id uuid, kind text, source_id text, title text, url text,
  chunk_index integer, content text, score double precision
)
language sql stable security invoker
set search_path = assistant, extensions, pg_temp
as $$
  with vec as (
    select c.id, row_number() over (order by c.embedding <=> query_embedding) as rank
    from note_chunks c
    where (kinds is null or c.kind = any (kinds))
      and 1 - (c.embedding <=> query_embedding) >= min_similarity
    order by c.embedding <=> query_embedding
    limit 50
  ),
  txt as (
    select c.id, row_number() over (order by ts_rank_cd(c.fts, q.query) desc) as rank
    from note_chunks c,
         lateral (select to_tsquery('simple', (
           select string_agg(quote_literal(t), ' | ') from unnest(query_terms) t where t <> ''
         )) as query) q
    where cardinality(query_terms) > 0
      and (kinds is null or c.kind = any (kinds))
      and c.fts @@ q.query
    order by ts_rank_cd(c.fts, q.query) desc
    limit 50
  ),
  fused as (
    select id, sum(1.0 / (rrf_k + rank)) as score
    from (select * from vec union all select * from txt) ranked
    group by id
  )
  select c.id, c.kind, c.source_id, c.title, c.url, c.chunk_index, c.content, f.score
  from fused f join note_chunks c on c.id = f.id
  order by f.score desc, c.id
  limit match_count;
$$;

grant execute on function assistant.search_note_chunks to authenticated;
