-- Sprint 1 Organization foundation.
-- Business-owned data is isolated by active authenticated membership. The
-- service role is intentionally not used as application authorization.

create type public.business_membership_role as enum ('OWNER', 'MANAGER', 'CASHIER');

create table public.businesses (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(btrim(name)) > 0),
  created_by uuid not null default auth.uid() references auth.users(id) on delete restrict,
  bootstrap_completed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.locations (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  name text not null check (length(btrim(name)) > 0),
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- The partial unique index is the V1 one-active-location invariant and is
-- safe under concurrent inserts/activation.
create unique index locations_one_active_per_business
  on public.locations (business_id)
  where is_active;
create index locations_business_id_idx on public.locations (business_id);

create table public.business_memberships (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  role public.business_membership_role not null,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint business_memberships_business_user_key unique (business_id, user_id)
);

create index business_memberships_user_id_idx on public.business_memberships (user_id);
create index business_memberships_business_id_idx on public.business_memberships (business_id);

comment on table public.businesses is 'V1 tenant root. Every business-owned record references this identity.';
comment on table public.locations is 'V1 physical location structure; at most one active location per business.';
comment on table public.business_memberships is 'Authenticated user membership and centralized organization role.';

-- Bootstrap completion is a durable, one-way marker. The membership trigger
-- stamps it in the same transaction as the first successful OWNER insert;
-- direct authenticated updates cannot set, clear, or change it.
create or replace function public.mark_business_bootstrap_completed()
returns trigger
language plpgsql
security definer
set search_path = public, auth, pg_temp
as $$
begin
  if new.role = 'OWNER' then
    update public.businesses
       set bootstrap_completed_at = coalesce(bootstrap_completed_at, now()),
           updated_at = now()
     where id = new.business_id
       and bootstrap_completed_at is null;
  end if;
  return new;
end;
$$;

create or replace function public.protect_business_bootstrap_marker()
returns trigger
language plpgsql
security definer
set search_path = public, auth, pg_temp
as $$
begin
  if tg_op = 'INSERT' and new.bootstrap_completed_at is not null then
    raise exception 'bootstrap_completed_at is managed by the organization bootstrap trigger';
  end if;

  if tg_op = 'UPDATE' and old.bootstrap_completed_at is distinct from new.bootstrap_completed_at then
    if old.bootstrap_completed_at is not null
       or pg_trigger_depth() < 2 then
      raise exception 'bootstrap_completed_at is immutable';
    end if;
  end if;

  return new;
end;
$$;

revoke all on function public.mark_business_bootstrap_completed() from public;
revoke all on function public.protect_business_bootstrap_marker() from public;

create trigger businesses_bootstrap_marker_guard
  before insert or update on public.businesses
  for each row execute function public.protect_business_bootstrap_marker();

create trigger business_memberships_mark_bootstrap_completed
  after insert on public.business_memberships
  for each row execute function public.mark_business_bootstrap_completed();

-- These helpers are SECURITY DEFINER only to avoid recursive membership RLS
-- evaluation. They expose booleans, set a safe search_path, and never return
-- tenant data. auth.uid() is the trusted request identity supplied by Supabase.
create or replace function public.current_user_has_active_membership(target_business_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public, auth, pg_temp
as $$
  select exists (
    select 1
      from public.business_memberships as membership
     where membership.business_id = target_business_id
       and membership.user_id = auth.uid()
       and membership.is_active
  );
$$;

create or replace function public.current_user_has_any_business_role(
  target_business_id uuid,
  allowed_roles public.business_membership_role[]
)
returns boolean
language sql
stable
security definer
set search_path = public, auth, pg_temp
as $$
  select exists (
    select 1
      from public.business_memberships as membership
     where membership.business_id = target_business_id
       and membership.user_id = auth.uid()
       and membership.is_active
       and membership.role = any(allowed_roles)
  );
$$;

-- A creator may see an INSERT ... RETURNING row only during the two-step
-- bootstrap window. Once any membership exists, visibility is derived solely
-- from active membership, including when the creator's membership is inactive.
create or replace function public.current_user_is_business_creator(target_business_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public, auth, pg_temp
as $$
  select exists (
    select 1
      from public.businesses as business
     where business.id = target_business_id
       and business.created_by = auth.uid()
  );
$$;

create or replace function public.current_user_can_bootstrap_business(target_business_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public, auth, pg_temp
as $$
  select exists (
    select 1
      from public.businesses as business
     where business.id = target_business_id
       and business.bootstrap_completed_at is null
  )
  and not exists (
    select 1
      from public.business_memberships as membership
     where membership.business_id = target_business_id
  );
$$;

revoke all on function public.current_user_has_active_membership(uuid) from public;
revoke all on function public.current_user_has_any_business_role(uuid, public.business_membership_role[]) from public;
revoke all on function public.current_user_is_business_creator(uuid) from public;
revoke all on function public.current_user_can_bootstrap_business(uuid) from public;
grant execute on function public.current_user_has_active_membership(uuid) to authenticated;
grant execute on function public.current_user_has_any_business_role(uuid, public.business_membership_role[]) to authenticated;
grant execute on function public.current_user_is_business_creator(uuid) to authenticated;
grant execute on function public.current_user_can_bootstrap_business(uuid) to authenticated;

-- Do not inherit broad Supabase defaults on these tenant tables. RLS is
-- defense in depth, while table ACLs independently deny anon, TRUNCATE,
-- REFERENCES, and TRIGGER privileges.
revoke all on public.businesses, public.locations, public.business_memberships from anon, authenticated;
grant select, insert, update, delete on public.businesses, public.locations, public.business_memberships to authenticated;

-- Future public tables created by this migration owner must not receive
-- blanket CRUD grants for API roles.
alter default privileges in schema public revoke all on tables from anon, authenticated;

alter table public.businesses enable row level security;
alter table public.locations enable row level security;
alter table public.business_memberships enable row level security;

-- Business visibility is membership-derived. Creation is limited to the
-- authenticated actor recorded in created_by; the initial OWNER membership
-- can then be inserted by that same actor.
create policy businesses_select_active_member
  on public.businesses for select to authenticated
  using (
    public.current_user_has_active_membership(id)
    or (
      created_by = auth.uid()
      and bootstrap_completed_at is null
      and not exists (
        select 1
          from public.business_memberships as membership
         where membership.business_id = id
      )
    )
  );

create policy businesses_insert_authenticated
  on public.businesses for insert to authenticated
  with check (created_by = auth.uid() and bootstrap_completed_at is null);

create policy businesses_update_owner
  on public.businesses for update to authenticated
  using (public.current_user_has_any_business_role(id, array['OWNER']::public.business_membership_role[]))
  with check (public.current_user_has_any_business_role(id, array['OWNER']::public.business_membership_role[]));

create policy businesses_delete_owner
  on public.businesses for delete to authenticated
  using (public.current_user_has_any_business_role(id, array['OWNER']::public.business_membership_role[]));

-- Active members may read all membership rows in their tenant so an Owner or
-- Manager can manage Cashiers; an inactive actor cannot read its own row.
create policy business_memberships_select_tenant
  on public.business_memberships for select to authenticated
  using (
    public.current_user_has_any_business_role(business_id, array['OWNER', 'MANAGER']::public.business_membership_role[])
    or (user_id = auth.uid() and is_active)
  );

-- The creator may establish the first OWNER membership. Existing Owners can
-- manage memberships; Managers may manage Cashier memberships only.
create policy business_memberships_insert_authorized
  on public.business_memberships for insert to authenticated
  with check (
    (
      public.current_user_is_business_creator(business_id)
      and public.current_user_can_bootstrap_business(business_id)
      and user_id = auth.uid()
      and role = 'OWNER'
    )
    or (
      public.current_user_has_any_business_role(business_id, array['OWNER']::public.business_membership_role[])
    )
    or (
      role = 'CASHIER'
      and public.current_user_has_any_business_role(business_id, array['MANAGER']::public.business_membership_role[])
    )
  );

create policy business_memberships_update_authorized
  on public.business_memberships for update to authenticated
  using (
    public.current_user_has_any_business_role(business_id, array['OWNER']::public.business_membership_role[])
    or (
      role = 'CASHIER'
      and public.current_user_has_any_business_role(business_id, array['MANAGER']::public.business_membership_role[])
    )
  )
  with check (
    public.current_user_has_any_business_role(business_id, array['OWNER']::public.business_membership_role[])
    or (
      role = 'CASHIER'
      and public.current_user_has_any_business_role(business_id, array['MANAGER']::public.business_membership_role[])
    )
  );

create policy business_memberships_delete_authorized
  on public.business_memberships for delete to authenticated
  using (
    public.current_user_has_any_business_role(business_id, array['OWNER', 'MANAGER']::public.business_membership_role[])
    and (role = 'CASHIER' or public.current_user_has_any_business_role(business_id, array['OWNER']::public.business_membership_role[]))
  );

create policy locations_select_tenant
  on public.locations for select to authenticated
  using (public.current_user_has_active_membership(business_id));

create policy locations_insert_manager_or_owner
  on public.locations for insert to authenticated
  with check (public.current_user_has_any_business_role(business_id, array['OWNER', 'MANAGER']::public.business_membership_role[]));

create policy locations_update_manager_or_owner
  on public.locations for update to authenticated
  using (public.current_user_has_any_business_role(business_id, array['OWNER', 'MANAGER']::public.business_membership_role[]))
  with check (public.current_user_has_any_business_role(business_id, array['OWNER', 'MANAGER']::public.business_membership_role[]));

create policy locations_delete_manager_or_owner
  on public.locations for delete to authenticated
  using (public.current_user_has_any_business_role(business_id, array['OWNER', 'MANAGER']::public.business_membership_role[]));
