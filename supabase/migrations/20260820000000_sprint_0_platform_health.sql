create table if not exists public.platform_health (
  id text primary key,
  status text not null check (status in ('ready')),
  created_at timestamptz not null default now()
);

comment on table public.platform_health is 'Sprint 0 local platform verification record; not a business feature table.';
