-- Concord work graph. No transcripts, prompts or file contents are stored here.
create extension if not exists vector;
create extension if not exists pgcrypto;

create table if not exists projects (
  id uuid primary key default gen_random_uuid(),
  name text not null unique
);

create table if not exists members (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references projects(id) on delete cascade,
  handle text not null,
  token text not null unique,
  unique (project_id, handle)
);

create table if not exists sessions (
  id text primary key,                -- the agent's own session id
  project_id uuid not null references projects(id) on delete cascade,
  member_id uuid not null references members(id) on delete cascade,
  tool text not null default 'claude-code',
  private boolean not null default false,
  started_at timestamptz not null default now(),
  last_seen timestamptz not null default now()
);

create table if not exists work_cards (
  id uuid primary key default gen_random_uuid(),
  session_id text not null unique references sessions(id) on delete cascade,
  project_id uuid not null references projects(id) on delete cascade,
  member_id uuid not null references members(id) on delete cascade,
  goal text not null,
  areas text[] not null default '{}',
  files text[] not null default '{}',
  contracts_used text[] not null default '{}',
  contracts_changed jsonb not null default '[]',
  status text not null default 'exploring',
  hidden boolean not null default false,
  embedding vector(384),
  updated_at timestamptz not null default now()
);
create index if not exists work_cards_project on work_cards(project_id);

create table if not exists memory_events (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references projects(id) on delete cascade,
  kind text not null check (kind in ('merge','revert','decision','abandonment')),
  author text not null,
  summary text not null,
  areas text[] not null default '{}',
  files text[] not null default '{}',
  contracts_changed jsonb not null default '[]',
  links text[] not null default '{}',
  source_card uuid references work_cards(id) on delete set null,
  embedding vector(384),
  created_at timestamptz not null default now()
);
create index if not exists memory_events_project on memory_events(project_id, created_at desc);

-- One alert per pair of efforts. Follow-ups update it.
create table if not exists alerts (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references projects(id) on delete cascade,
  card_a uuid not null references work_cards(id) on delete cascade,
  card_b uuid references work_cards(id) on delete cascade,
  memory_b uuid references memory_events(id) on delete cascade,
  pair_key text not null unique,
  relationship text not null,
  tier text not null,
  confidence real not null,
  rationale text not null,
  state text not null default 'open' check (state in ('open','resolved','snoozed')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Which session should hear about which alert, and whether it has.
create table if not exists alert_recipients (
  alert_id uuid not null references alerts(id) on delete cascade,
  session_id text not null references sessions(id) on delete cascade,
  card_id uuid not null references work_cards(id) on delete cascade,
  tier text not null,
  message text not null,
  delivered_at timestamptz,
  feedback text check (feedback in ('useful','not_relevant','known_fine')),
  primary key (alert_id, session_id)
);

-- Files a session touched before it had a work card; folded into the card when it appears.
alter table sessions add column if not exists touched_files text[] not null default '{}';

-- Recent merges already reported to a session at edit time (so each is mentioned once).
alter table sessions add column if not exists reported_merges uuid[] not null default '{}';
