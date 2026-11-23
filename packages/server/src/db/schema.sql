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

-- Product auth: tokens are stored only as SHA-256 hashes; members have roles; teammates join via one-time invites.
alter table members add column if not exists role text not null default 'member' check (role in ('admin','member'));
alter table members add column if not exists token_hash text;
do $$ begin
  if exists (select 1 from information_schema.columns where table_name = 'members' and column_name = 'token') then
    update members set token_hash = encode(digest(token, 'sha256'), 'hex') where token_hash is null;
    alter table members drop column token;
  end if;
end $$;
create unique index if not exists members_token_hash on members(token_hash);
alter table members add column if not exists created_at timestamptz not null default now();

create table if not exists invites (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references projects(id) on delete cascade,
  code_hash text not null unique,
  created_by uuid not null references members(id) on delete cascade,
  expires_at timestamptz not null,
  used_by uuid references members(id) on delete set null,
  used_at timestamptz,
  created_at timestamptz not null default now()
);

-- Placeholder cards the server creates when a session edits files without having shared a card.
-- They carry files and areas only (no goal embedding), so they match on overlap, never as "duplicate".
alter table work_cards add column if not exists auto boolean not null default false;

-- GitHub App integration. An installation is bound to a project only through the `concord github connect` flow,
-- which proves the GitHub user can see that installation. A repo then opts in by committing .concord.json.
create table if not exists github_installations (
  installation_id bigint not null,
  project_id uuid not null references projects(id) on delete cascade,
  account_login text not null,
  linked_by uuid references members(id) on delete set null,
  github_user text,
  created_at timestamptz not null default now(),
  primary key (installation_id, project_id)
);

create table if not exists github_link_states (
  state_hash text primary key,
  project_id uuid not null references projects(id) on delete cascade,
  member_id uuid not null references members(id) on delete cascade,
  expires_at timestamptz not null
);

-- Merges from GitHub are idempotent per PR (webhooks are redelivered), and a revert marks the merge it undoes.
alter table memory_events add column if not exists external_id text;
alter table memory_events add column if not exists reverted_at timestamptz;
create unique index if not exists memory_events_external on memory_events(project_id, external_id);

-- One sign-in token per device, so a person can use several machines and revoke one (a lost laptop) on its own.
-- members.token_hash was the single token per member before this; existing tokens move here and keep working.
create table if not exists member_tokens (
  id uuid primary key default gen_random_uuid(),
  member_id uuid not null references members(id) on delete cascade,
  token_hash text not null unique,
  device text not null,
  created_at timestamptz not null default now(),
  last_used_at timestamptz
);
create index if not exists member_tokens_member on member_tokens(member_id);
insert into member_tokens (member_id, token_hash, device, created_at)
  select id, token_hash, 'first device', created_at from members where token_hash is not null
  on conflict (token_hash) do nothing;
alter table members alter column token_hash drop not null;
update members set token_hash = null where token_hash is not null;

-- `concord login` in progress: GitHub's device flow, polled by the server so it verifies the GitHub user itself.
create table if not exists device_logins (
  login_hash text primary key,
  device_code text not null,
  device text not null,
  project text,
  interval_s int not null,
  next_poll_at timestamptz not null default now(),
  expires_at timestamptz not null
);

-- Handles proven through GitHub sign-in (join, project create or login). Members who joined by typing a username
-- on a server without a GitHub App stay unverified until they sign in with GitHub.
alter table members add column if not exists verified boolean not null default false;
-- A pending GitHub sign-in can also finish a join (with an invite) or a project creation.
alter table device_logins add column if not exists kind text not null default 'login' check (kind in ('login','join','create'));
alter table device_logins add column if not exists invite_hash text;
alter table device_logins add column if not exists claimed_handle text;

-- Web panel sign-in: `concord open` mints a one-time link code, exchanged in the browser for a session cookie.
create table if not exists web_links (
  code_hash text primary key,
  member_id uuid not null references members(id) on delete cascade,
  expires_at timestamptz not null,
  used_at timestamptz
);
create table if not exists web_sessions (
  token_hash text primary key,
  member_id uuid not null references members(id) on delete cascade,
  csrf text not null,
  expires_at timestamptz not null
);
