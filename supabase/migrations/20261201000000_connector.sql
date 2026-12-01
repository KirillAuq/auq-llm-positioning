-- Background audits, personal access keys for the Claude connector, and client share links.

-- An audit run on the server, one step at a time. "state" holds the work so far;
-- "claimed_at" stops two server calls from running the same step at once.
create table public.audits (
  id uuid primary key default gen_random_uuid(),
  status text not null default 'running' check (status in ('running', 'done', 'failed')),
  step int not null default 0,
  attempts int not null default 0,
  input jsonb not null,
  state jsonb not null default '{}'::jsonb,
  report_id uuid references public.reports (id) on delete set null,
  error text,
  client_id uuid references public.clients (id) on delete set null,
  created_by uuid references auth.users (id) on delete set null,
  created_by_email text,
  claimed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Only a hash of each key is kept, so a key cannot be read back out of the database.
create table public.access_keys (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  key_hash text not null unique,
  label text not null default '',
  created_at timestamptz not null default now(),
  last_used_at timestamptz
);
create index access_keys_user_idx on public.access_keys (user_id);

-- Set when a report has a public link for sending to a client; null means not shared.
alter table public.reports add column if not exists share_token text unique;

alter table public.audits enable row level security;
alter table public.access_keys enable row level security;
grant all on public.audits, public.access_keys to service_role;
