create extension if not exists vector;
create table if not exists orgs(id serial primary key, name text not null, key_hash text unique not null);
alter table orgs alter column key_hash drop not null;
alter table orgs add column if not exists public_slug text;
create unique index if not exists orgs_public_slug on orgs(public_slug) where public_slug is not null;
create table if not exists documents(
  id serial primary key,
  org_id int not null references orgs on delete cascade,
  title text not null,
  created_at timestamptz not null default now()
);
create index if not exists documents_org_created_at on documents(org_id, created_at desc);
create table if not exists users(
  id serial primary key,
  org_id int not null references orgs on delete cascade,
  email text not null,
  password_hash text not null,
  role text not null check(role in ('admin','agent')),
  created_at timestamptz not null default now()
);
create unique index if not exists users_org_email on users(org_id, email);
create table if not exists sessions(
  id text primary key,
  org_id int not null references orgs on delete cascade,
  user_id int not null references users on delete cascade,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);
create index if not exists sessions_org_expiry on sessions(org_id, expires_at);
create table if not exists chunks(
  id serial primary key, org_id int not null references orgs, title text not null, body text not null,
  embedding vector, embedding_model text);
alter table chunks add column if not exists embedding vector;
alter table chunks add column if not exists embedding_model text;
alter table chunks add column if not exists created_at timestamptz not null default now();
create unique index if not exists chunks_org_body_unique on chunks(org_id, md5(body));
create index if not exists chunks_fts on chunks using gin(to_tsvector('english', body));
create table if not exists document_chunks(
  document_id int not null references documents on delete cascade,
  chunk_id int not null references chunks on delete cascade,
  primary key(document_id, chunk_id)
);
create index if not exists document_chunks_chunk on document_chunks(chunk_id);
insert into documents(org_id,title,created_at)
select c.org_id, c.title, min(c.created_at)
from chunks c
where not exists (
  select 1
  from document_chunks dc
  join chunks linked on linked.id=dc.chunk_id
  where linked.org_id=c.org_id and linked.title=c.title
)
group by c.org_id,c.title;
insert into document_chunks(document_id,chunk_id)
select d.id,c.id
from chunks c
join lateral (
  select d.id
  from documents d
  where d.org_id=c.org_id and d.title=c.title
  order by d.id
  limit 1
) d on true
where not exists (select 1 from document_chunks dc where dc.chunk_id=c.id)
on conflict do nothing;
create table if not exists tickets(
  id serial primary key, org_id int not null references orgs, question text not null,
  status text not null default 'queued', attempts int not null default 0,
  run_after timestamptz not null default now(), locked_at timestamptz,
  draft text, sources jsonb, error text, latency_ms int);
alter table tickets add column if not exists customer_email text;
alter table tickets add column if not exists is_public boolean not null default false;
alter table tickets add column if not exists created_at timestamptz not null default now();
alter table tickets add column if not exists input_tokens int;
alter table tickets add column if not exists output_tokens int;
alter table tickets add column if not exists cost_usd numeric(18,10);
create index if not exists tickets_public_org_created_at
  on tickets(org_id, created_at) where is_public;
create index if not exists tickets_org_created_at on tickets(org_id, created_at);
