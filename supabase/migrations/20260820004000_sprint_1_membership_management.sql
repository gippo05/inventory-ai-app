-- Sprint 1 membership management hardening. Ownership transfer is deliberately
-- absent: the bootstrap OWNER is immutable while its Business exists.

create or replace function public.protect_business_membership_management()
returns trigger
language plpgsql
security definer
set search_path = public, auth, pg_temp
as $$
begin
  if tg_op = 'INSERT' then
    if new.role = 'OWNER' and not (
      public.current_user_is_business_creator(new.business_id)
      and public.current_user_can_bootstrap_business(new.business_id)
      and new.user_id = auth.uid()
    ) then
      raise exception using errcode = '23514', message = 'OWNER membership is immutable outside initial bootstrap';
    end if;
    return new;
  end if;

  if tg_op = 'DELETE' then
    -- Tenant-root deletion may cascade after the Business row is gone. Direct
    -- membership deletion is not part of this slice; deactivation is explicit.
    if not exists (select 1 from public.businesses where id = old.business_id) then
      return old;
    end if;
    if old.role = 'OWNER' then
      raise exception using errcode = '23514', message = 'OWNER membership is immutable';
    end if;
    raise exception using errcode = '23514', message = 'Membership deletion is not supported; deactivate it';
  end if;

  if old.id is distinct from new.id
     or old.business_id is distinct from new.business_id
     or old.user_id is distinct from new.user_id then
    raise exception using errcode = '23514', message = 'Membership identity is immutable';
  end if;
  if old.role = 'OWNER' or new.role = 'OWNER' then
    raise exception using errcode = '23514', message = 'OWNER membership is immutable';
  end if;
  return new;
end;
$$;

revoke all on function public.protect_business_membership_management() from public, anon, authenticated, inventory_app;

create trigger business_memberships_protect_management
  before insert or update or delete on public.business_memberships
  for each row execute function public.protect_business_membership_management();

-- Browser/authenticated access is read-only. Membership mutations are routed
-- through Server Actions and actor-scoped inventory_app transactions.
revoke insert, update, delete on public.business_memberships from authenticated;
revoke delete on public.business_memberships from inventory_app;

drop policy business_memberships_select_tenant on public.business_memberships;
drop policy business_memberships_insert_authorized on public.business_memberships;
drop policy business_memberships_update_authorized on public.business_memberships;
drop policy business_memberships_delete_authorized on public.business_memberships;

create policy business_memberships_select_managed
  on public.business_memberships for select to authenticated, inventory_app
  using (
    (user_id = auth.uid() and is_active)
    or public.current_user_has_any_business_role(
      business_id, array['OWNER']::public.business_membership_role[]
    )
    or (
      role = 'CASHIER'
      and public.current_user_has_any_business_role(
        business_id, array['MANAGER']::public.business_membership_role[]
      )
    )
  );

create policy business_memberships_insert_managed
  on public.business_memberships for insert to inventory_app
  with check (
    (
      role = 'OWNER'
      and public.current_user_is_business_creator(business_id)
      and public.current_user_can_bootstrap_business(business_id)
      and user_id = auth.uid()
    )
    or (
      role in ('MANAGER', 'CASHIER')
      and public.current_user_has_any_business_role(
        business_id, array['OWNER']::public.business_membership_role[]
      )
    )
    or (
      role = 'CASHIER'
      and public.current_user_has_any_business_role(
        business_id, array['MANAGER']::public.business_membership_role[]
      )
    )
  );

create policy business_memberships_update_managed
  on public.business_memberships for update to inventory_app
  using (
    role <> 'OWNER'
    and (
      public.current_user_has_any_business_role(
        business_id, array['OWNER']::public.business_membership_role[]
      )
      or (
        role = 'CASHIER'
        and public.current_user_has_any_business_role(
          business_id, array['MANAGER']::public.business_membership_role[]
        )
      )
    )
  )
  with check (
    role <> 'OWNER'
    and (
      public.current_user_has_any_business_role(
        business_id, array['OWNER']::public.business_membership_role[]
      )
      or (
        role = 'CASHIER'
        and public.current_user_has_any_business_role(
          business_id, array['MANAGER']::public.business_membership_role[]
        )
      )
    )
  );

comment on function public.protect_business_membership_management() is
  'Enforces immutable membership identity, immutable bootstrap OWNER, and deactivate-not-delete semantics.';
