-- Sprint 1 Catalog application hardening.
-- Browser-facing Supabase `authenticated` sessions are read-only for Catalog.
-- Authoritative mutations require the externally provisioned runtime login to
-- enter the actor-scoped `inventory_app` role.

revoke insert, update, delete on
  public.products,
  public.bundles,
  public.bundle_components
from authenticated;

drop policy products_insert_manager_or_owner on public.products;
drop policy products_update_manager_or_owner on public.products;
drop policy bundles_insert_manager_or_owner on public.bundles;
drop policy bundles_update_manager_or_owner on public.bundles;
drop policy bundle_components_insert_manager_or_owner on public.bundle_components;
drop policy bundle_components_update_manager_or_owner on public.bundle_components;
drop policy bundle_components_delete_manager_or_owner on public.bundle_components;

create policy products_insert_manager_or_owner
  on public.products for insert to inventory_app
  with check (public.current_user_has_any_business_role(
    business_id, array['OWNER', 'MANAGER']::public.business_membership_role[]
  ));
create policy products_update_manager_or_owner
  on public.products for update to inventory_app
  using (public.current_user_has_any_business_role(
    business_id, array['OWNER', 'MANAGER']::public.business_membership_role[]
  ))
  with check (public.current_user_has_any_business_role(
    business_id, array['OWNER', 'MANAGER']::public.business_membership_role[]
  ));

create policy bundles_insert_manager_or_owner
  on public.bundles for insert to inventory_app
  with check (public.current_user_has_any_business_role(
    business_id, array['OWNER', 'MANAGER']::public.business_membership_role[]
  ));
create policy bundles_update_manager_or_owner
  on public.bundles for update to inventory_app
  using (public.current_user_has_any_business_role(
    business_id, array['OWNER', 'MANAGER']::public.business_membership_role[]
  ))
  with check (public.current_user_has_any_business_role(
    business_id, array['OWNER', 'MANAGER']::public.business_membership_role[]
  ));

create policy bundle_components_insert_manager_or_owner
  on public.bundle_components for insert to inventory_app
  with check (public.current_user_has_any_business_role(
    business_id, array['OWNER', 'MANAGER']::public.business_membership_role[]
  ));
create policy bundle_components_update_manager_or_owner
  on public.bundle_components for update to inventory_app
  using (public.current_user_has_any_business_role(
    business_id, array['OWNER', 'MANAGER']::public.business_membership_role[]
  ))
  with check (public.current_user_has_any_business_role(
    business_id, array['OWNER', 'MANAGER']::public.business_membership_role[]
  ));
create policy bundle_components_delete_manager_or_owner
  on public.bundle_components for delete to inventory_app
  using (public.current_user_has_any_business_role(
    business_id, array['OWNER', 'MANAGER']::public.business_membership_role[]
  ));

-- Archive is terminal at the persistence boundary. Application checks provide
-- an earlier typed error, while this trigger protects against direct SQL,
-- alternate repositories, and future implementation mistakes.
create or replace function public.protect_terminal_catalog_archive()
returns trigger
language plpgsql
security definer
set search_path = public, auth, pg_temp
as $$
begin
  if old.archived_at is not null and new is distinct from old then
    raise exception using errcode = '23514', message = 'Archived Catalog item is immutable';
  end if;
  return new;
end;
$$;

revoke all on function public.protect_terminal_catalog_archive()
from public, anon, authenticated, inventory_app;

create trigger products_protect_terminal_archive
  before update on public.products
  for each row execute function public.protect_terminal_catalog_archive();

create trigger bundles_protect_terminal_archive
  before update on public.bundles
  for each row execute function public.protect_terminal_catalog_archive();

comment on function public.protect_terminal_catalog_archive() is
  'Makes Product and Bundle archive state terminal and all archived rows immutable.';
