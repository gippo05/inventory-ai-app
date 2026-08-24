-- Sprint 1 application authorization role.
--
-- This is an authorization role only. It intentionally has NOLOGIN and no
-- password. Deployment provisions a separate login role externally, grants
-- that role membership in inventory_app, and uses SET ROLE per transaction.
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'inventory_app') then
    create role inventory_app
      nosuperuser
      nocreatedb
      nocreaterole
      noinherit
      nologin
      noreplication
      nobypassrls;
  else
    -- Roles are cluster-global and survive a schema reset. Do not silently
    -- appropriate an unsafe name collision: a legitimate prior application
    -- role must already have the exact non-privileged authorization shape.
    if exists (
      select 1
      from pg_roles
      where rolname = 'inventory_app'
        and (rolsuper or rolcreatedb or rolcreaterole or rolinherit or rolcanlogin or rolreplication or rolbypassrls)
    ) then
      raise exception 'existing inventory_app role has unsafe attributes';
    end if;

    -- PostgreSQL 17 membership-level options can override a role's NOINHERIT
    -- default or permit SET ROLE. The authorization role must not itself be a
    -- member of any other role.
    if exists (
      select 1
      from pg_auth_members membership
      join pg_roles member_role on member_role.oid = membership.member
      where member_role.rolname = 'inventory_app'
    ) then
      raise exception 'existing inventory_app role has outbound memberships';
    end if;

    -- CREATE OR REPLACE preserves function ownership, so checking only table
    -- owners would allow a colliding role to retain control of an RLS helper.
    -- A dedicated authorization role owns no database or database-local object.
    if exists (
      select 1
      from pg_shdepend dependency
      join pg_roles owner_role on owner_role.oid = dependency.refobjid
      where dependency.refclassid = 'pg_authid'::regclass
        and dependency.deptype = 'o'
        and owner_role.rolname = 'inventory_app'
    ) then
      raise exception 'existing inventory_app role owns database objects';
    end if;

    -- Likewise, no role-specific ACL may predate this migration. Otherwise a
    -- colliding role could retain access to auth tables or other objects that
    -- are outside the frozen application-role allow-list granted below.
    if exists (
      select 1
      from pg_shdepend dependency
      join pg_roles grantee_role on grantee_role.oid = dependency.refobjid
      where dependency.refclassid = 'pg_authid'::regclass
        and dependency.deptype = 'a'
        and grantee_role.rolname = 'inventory_app'
    ) then
      raise exception 'existing inventory_app role has pre-existing database privileges';
    end if;
  end if;
end
$$;

grant usage on schema public to inventory_app;
grant usage on type public.business_membership_role to inventory_app;
grant select, insert, update, delete on
  public.businesses,
  public.locations,
  public.business_memberships
to inventory_app;

-- The helper functions are SECURITY DEFINER and expose only authorization
-- booleans. The application role needs no direct access to auth.users.
grant execute on function public.current_user_has_active_membership(uuid) to inventory_app;
grant execute on function public.current_user_has_any_business_role(uuid, public.business_membership_role[]) to inventory_app;
grant execute on function public.current_user_is_business_creator(uuid) to inventory_app;
grant execute on function public.current_user_can_bootstrap_business(uuid) to inventory_app;

-- RLS policies are shared by the authenticated API role and the explicit
-- non-bypass application role after SET LOCAL ROLE inventory_app.
alter policy businesses_select_active_member on public.businesses to authenticated, inventory_app;
alter policy businesses_insert_authenticated on public.businesses to authenticated, inventory_app;
alter policy businesses_update_owner on public.businesses to authenticated, inventory_app;
alter policy businesses_delete_owner on public.businesses to authenticated, inventory_app;
alter policy business_memberships_select_tenant on public.business_memberships to authenticated, inventory_app;
alter policy business_memberships_insert_authorized on public.business_memberships to authenticated, inventory_app;
alter policy business_memberships_update_authorized on public.business_memberships to authenticated, inventory_app;
alter policy business_memberships_delete_authorized on public.business_memberships to authenticated, inventory_app;
alter policy locations_select_tenant on public.locations to authenticated, inventory_app;
alter policy locations_insert_manager_or_owner on public.locations to authenticated, inventory_app;
alter policy locations_update_manager_or_owner on public.locations to authenticated, inventory_app;
alter policy locations_delete_manager_or_owner on public.locations to authenticated, inventory_app;
