-- Sprint 3A Catalog Commerce authoritative snapshot locks.
--
-- Cashier Commerce reads need FOR SHARE semantics, but PostgreSQL evaluates
-- row-locking SELECTs against the existing UPDATE policy. Keep mutation RLS
-- Owner/Manager-only and expose only these membership-checked lock helpers to
-- the trusted runtime. The caller's transaction owns and retains the lock.

create or replace function public.lock_catalog_product_for_commerce(
  target_business_id uuid,
  target_product_id uuid
)
returns table (id uuid)
language plpgsql
security definer
set search_path = public, auth, pg_temp
as $$
begin
  if not public.current_user_has_active_membership(target_business_id) then
    return;
  end if;

  return query
    select product.id
      from public.products as product
     where product.business_id = target_business_id
       and product.id = target_product_id
     for share;
end;
$$;

create or replace function public.lock_catalog_bundle_for_commerce(
  target_business_id uuid,
  target_bundle_id uuid
)
returns table (id uuid)
language plpgsql
security definer
set search_path = public, auth, pg_temp
as $$
begin
  if not public.current_user_has_active_membership(target_business_id) then
    return;
  end if;

  return query
    select bundle.id
      from public.bundles as bundle
     where bundle.business_id = target_business_id
       and bundle.id = target_bundle_id
     for share;
end;
$$;

revoke all on function public.lock_catalog_product_for_commerce(uuid, uuid) from public, anon, authenticated, inventory_app;
revoke all on function public.lock_catalog_bundle_for_commerce(uuid, uuid) from public, anon, authenticated, inventory_app;
grant execute on function public.lock_catalog_product_for_commerce(uuid, uuid) to inventory_app;
grant execute on function public.lock_catalog_bundle_for_commerce(uuid, uuid) to inventory_app;
