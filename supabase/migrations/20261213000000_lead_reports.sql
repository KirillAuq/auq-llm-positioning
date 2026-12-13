-- Keep a visitor's finished report with their record, so the admin can open it.
alter table public.leads add column if not exists report jsonb;
alter table public.leads add column if not exists report_at timestamptz;
