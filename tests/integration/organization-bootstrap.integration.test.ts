import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  BootstrapBusiness,
  DrizzleOrganizationRepository,
  DrizzleOrganizationRepositoryFactory,
  type OrganizationBootstrapRepository,
} from "../../src/modules/organization";
import { asActorId, asBusinessId, asLocationId } from "../../src/shared/primitives/identifiers";
import { createDatabaseConnection, createVerifiedRuntimeDatabaseConnection, type DatabaseConnection } from "../../src/shared/infrastructure/database/client";
import { DrizzleTransactionManager } from "../../src/shared/infrastructure/database/transaction-manager";

describe("Organization Drizzle repository and actor-scoped bootstrap", () => {
  let connection: DatabaseConnection | undefined;
  let runtimeConnection: DatabaseConnection | undefined;
  let runtimeRoleName = "";
  let runtimePassword = "";
  let runtimeUrl = "";
  const actorA = asActorId(randomUUID());
  const actorB = asActorId(randomUUID());
  const foreignBusiness = asBusinessId(randomUUID());
  const foreignLocation = asLocationId(randomUUID());
  const createdBusinesses: string[] = [];

  function database(): DatabaseConnection {
    if (!connection) throw new Error("Database connection is not initialized");
    return connection;
  }

  function runtimeDatabase(): DatabaseConnection {
    if (!runtimeConnection) throw new Error("Runtime database connection is not initialized");
    return runtimeConnection;
  }

  beforeAll(async () => {
    connection = createDatabaseConnection(undefined, { max: 1 });
    try {
      await connection.sql`select 1`;
      const migration = await connection.sql`
        select to_regclass('public.businesses') as businesses,
               to_regclass('public.locations') as locations,
               to_regclass('public.business_memberships') as memberships,
               exists (select 1 from pg_roles where rolname = 'inventory_app') as application_role
      `;
      if (!migration[0]?.businesses || !migration[0]?.locations || !migration[0]?.memberships || !migration[0]?.application_role) {
        throw new Error("Sprint 1 Organization migrations are not applied. Run the orchestrator-owned db:reset first.");
      }

      for (const [id, label] of [[actorA, "a"], [actorB, "b"]] as const) {
        await connection.sql`
          insert into auth.users (id, aud, role, email, email_confirmed_at, created_at, updated_at, raw_app_meta_data, raw_user_meta_data)
          values (${id}::uuid, 'authenticated', 'authenticated', ${`bootstrap-${label}-${id}@example.test`}, now(), now(), now(), '{}'::jsonb, '{}'::jsonb)
          on conflict (id) do nothing
        `;
      }

      await connection.sql.begin(async (client) => {
        await client.unsafe("select set_config('request.jwt.claim.sub', $1, true)", [actorB]);
        await client.unsafe(
          "insert into public.businesses (id, name, created_by) values ($1::uuid, 'Foreign Business', $2::uuid)",
          [foreignBusiness, actorB],
        );
        await client.unsafe(
          "insert into public.business_memberships (business_id, user_id, role) values ($1::uuid, $2::uuid, 'OWNER')",
          [foreignBusiness, actorB],
        );
        await client.unsafe(
          "insert into public.locations (id, business_id, name, is_active) values ($1::uuid, $2::uuid, 'Foreign Location', true)",
          [foreignLocation, foreignBusiness],
        );
      });
      runtimeRoleName = `inventory_runtime_${randomUUID().replaceAll("-", "")}`;
      runtimePassword = randomUUID();
      // The generated UUID alphabet is restricted to safe string characters;
      // no credential is persisted in source or test output.
      await connection.sql.unsafe(`create role ${runtimeRoleName} login nosuperuser nocreatedb nocreaterole noinherit noreplication nobypassrls password '${runtimePassword}'`);
      await connection.sql.unsafe(`grant inventory_app to ${runtimeRoleName} with inherit false, set true`);
      runtimeUrl = `postgresql://${runtimeRoleName}:${runtimePassword}@127.0.0.1:54322/postgres`;
      runtimeConnection = await createVerifiedRuntimeDatabaseConnection(
        runtimeUrl,
        { max: 1 },
      );
    } catch (error) {
      await runtimeConnection?.close();
      runtimeConnection = undefined;
      await connection.sql`delete from public.businesses where id = ${foreignBusiness}::uuid`;
      await connection.sql`delete from auth.users where id in (${actorA}::uuid, ${actorB}::uuid)`;
      if (runtimeRoleName) await connection.sql.unsafe(`drop role ${runtimeRoleName}`);
      await connection.close();
      connection = undefined;
      throw new Error(`Local PostgreSQL Organization setup failed: ${String(error)}`);
    }
  });

  afterAll(async () => {
    if (!connection) return;
    await runtimeConnection?.close();
    runtimeConnection = undefined;
    await connection.sql`delete from public.businesses where id = ${foreignBusiness}::uuid`;
    for (const id of createdBusinesses) await connection.sql`delete from public.businesses where id = ${id}::uuid`;
    await connection.sql`delete from auth.users where id in (${actorA}::uuid, ${actorB}::uuid)`;
    if (runtimeRoleName) await connection.sql.unsafe(`drop role ${runtimeRoleName}`);
    await connection.close();
    connection = undefined;
  });

  it("defines the non-bypass role, minimal table grants, and RLS policy coverage", async () => {
    const attributes = await database().sql`
      select rolsuper, rolcreatedb, rolcreaterole, rolinherit, rolcanlogin,
             rolreplication, rolbypassrls
      from pg_roles where rolname = 'inventory_app'
    `;
    expect(attributes).toEqual([{
      rolsuper: false,
      rolcreatedb: false,
      rolcreaterole: false,
      rolinherit: false,
      rolcanlogin: false,
      rolreplication: false,
      rolbypassrls: false,
    }]);

    const unsafeShape = await database().sql`
      select
        exists (
          select 1 from pg_auth_members membership
          join pg_roles member_role on member_role.oid = membership.member
          where member_role.rolname = 'inventory_app'
        ) as has_outbound_membership,
        exists (
          select 1 from pg_shdepend dependency
          join pg_roles owner_role on owner_role.oid = dependency.refobjid
          where dependency.refclassid = 'pg_authid'::regclass
            and dependency.deptype = 'o'
            and owner_role.rolname = 'inventory_app'
            and (
              dependency.dbid = (select oid from pg_database where datname = current_database())
              or (
                dependency.dbid = 0
                and dependency.classid = 'pg_database'::regclass
                and dependency.objid = (select oid from pg_database where datname = current_database())
              )
            )
        ) as owns_application_database_object
    `;
    expect(unsafeShape).toEqual([{ has_outbound_membership: false, owns_application_database_object: false }]);

    const grants = await database().sql`
      select has_table_privilege('inventory_app', 'public.businesses', 'SELECT') as can_select,
             has_table_privilege('inventory_app', 'public.businesses', 'INSERT') as can_insert,
             has_table_privilege('inventory_app', 'public.businesses', 'UPDATE') as can_update,
             has_table_privilege('inventory_app', 'public.businesses', 'DELETE') as can_delete,
             has_table_privilege('inventory_app', 'public.businesses', 'TRUNCATE') as can_truncate,
             has_table_privilege('inventory_app', 'public.businesses', 'TRIGGER') as can_trigger
    `;
    expect(grants).toEqual([{ can_select: true, can_insert: true, can_update: true, can_delete: true, can_truncate: false, can_trigger: false }]);

    const directAcl = await database().sql`
      with role_info as (
        select oid from pg_roles where rolname = 'inventory_app'
      ), direct_grants as (
        select 'table'::text as kind,
               namespace.nspname || '.' || relation.relname as object_name,
               privilege.privilege_type
        from pg_class relation
        join pg_namespace namespace on namespace.oid = relation.relnamespace
        cross join lateral aclexplode(relation.relacl) privilege
        where privilege.grantee = (select oid from role_info)
        union all
        select 'function', procedure.oid::regprocedure::text, privilege.privilege_type
        from pg_proc procedure
        cross join lateral aclexplode(procedure.proacl) privilege
        where privilege.grantee = (select oid from role_info)
        union all
        select 'schema', namespace.nspname, privilege.privilege_type
        from pg_namespace namespace
        cross join lateral aclexplode(namespace.nspacl) privilege
        where privilege.grantee = (select oid from role_info)
        union all
        select 'type', namespace.nspname || '.' || type_info.typname, privilege.privilege_type
        from pg_type type_info
        join pg_namespace namespace on namespace.oid = type_info.typnamespace
        cross join lateral aclexplode(type_info.typacl) privilege
        where privilege.grantee = (select oid from role_info)
        union all
        select 'database', database_info.datname, privilege.privilege_type
        from pg_database database_info
        cross join lateral aclexplode(database_info.datacl) privilege
        where database_info.datname = current_database()
          and privilege.grantee = (select oid from role_info)
      )
      select count(*)::int as total,
             count(*) filter (where not (
               (kind = 'schema' and object_name = 'public' and privilege_type = 'USAGE')
               or (kind = 'type' and object_name in (
                  'public.business_membership_role',
                  'public.catalog_item_status',
                  'public.catalog_price_kind',
                  'public.stock_movement_type',
                  'public.stock_reservation_status',
                  'public.sales_channel',
                  'public.payment_terms',
                  'public.payment_method',
                  'public.order_fulfillment_status',
                  'public.order_item_target_type',
                  'public.price_tier'
               ) and privilege_type = 'USAGE')
               or (kind = 'table' and object_name in (
                 'public.businesses',
                 'public.locations',
                 'public.bundle_components',
                  'public.product_images'
                ) and privilege_type in ('SELECT', 'INSERT', 'UPDATE', 'DELETE'))
                or (kind = 'table' and object_name = 'public.inventory_positions'
                  and privilege_type in ('SELECT', 'INSERT', 'UPDATE'))
                or (kind = 'table' and object_name = 'public.stock_movements'
                  and privilege_type in ('SELECT', 'INSERT'))
                or (kind = 'table' and object_name = 'public.idempotency_records'
                  and privilege_type in ('SELECT', 'INSERT', 'UPDATE'))
                or (kind = 'table' and object_name = 'public.outbox_events'
                  and privilege_type in ('SELECT', 'INSERT'))
                or (kind = 'table' and object_name = 'public.stock_reservations'
                  and privilege_type in ('SELECT', 'INSERT', 'UPDATE'))
               or (kind = 'table' and object_name = 'public.returns'
                 and privilege_type in ('SELECT', 'INSERT'))
               or (kind = 'table' and object_name = 'public.return_items'
                 and privilege_type in ('SELECT', 'INSERT', 'UPDATE'))
               or (kind = 'table' and object_name = 'public.refund_requests'
                 and privilege_type in ('SELECT', 'INSERT', 'UPDATE'))
               or (kind = 'table' and object_name = 'public.refunds'
                 and privilege_type in ('SELECT', 'INSERT'))
               or (kind = 'table' and object_name = 'public.business_memberships'
                 and privilege_type in ('SELECT', 'INSERT', 'UPDATE'))
               or (kind = 'table' and object_name in (
                 'public.products',
                 'public.bundles'
               ) and privilege_type in ('SELECT', 'INSERT', 'UPDATE'))
               or (kind = 'table' and object_name = 'public.catalog_price_history' and privilege_type = 'SELECT')
               or (kind = 'table' and object_name in (
                  'public.orders',
                  'public.order_items',
                  'public.payments'
                ) and privilege_type in ('SELECT', 'INSERT', 'UPDATE'))
               or (kind = 'function' and object_name in (
                 'current_user_has_active_membership(uuid)',
                 'current_user_has_any_business_role(uuid,business_membership_role[])',
                 'current_user_is_business_creator(uuid)',
                 'current_user_can_bootstrap_business(uuid)',
                 'lock_catalog_product_for_commerce(uuid,uuid)',
                 'lock_catalog_bundle_for_commerce(uuid,uuid)',
                 'return_historical_components(uuid,uuid)',
                 'sprint_4g_audit_operation_allowed(uuid,text)'
               ) and privilege_type = 'EXECUTE')
             ))::int as unexpected
      from direct_grants
    `;
    expect(directAcl).toEqual([{ total: 76, unexpected: 0 }]);

    const dependencyAllowList = await database().sql`
      select count(*)::int as total,
             count(*) filter (where not (
               dependency.deptype = 'a'
               and dependency.dbid = (select oid from pg_database where datname = current_database())
               and (
                 (dependency.classid = 'pg_namespace'::regclass and dependency.objid = 'public'::regnamespace)
                 or (dependency.classid = 'pg_type'::regclass and dependency.objid in (
                    'public.business_membership_role'::regtype,
                    'public.catalog_item_status'::regtype,
                    'public.catalog_price_kind'::regtype,
                    'public.stock_movement_type'::regtype,
                    'public.stock_reservation_status'::regtype,
                    'public.sales_channel'::regtype,
                    'public.payment_terms'::regtype,
                    'public.payment_method'::regtype,
                    'public.order_fulfillment_status'::regtype,
                    'public.order_item_target_type'::regtype,
                    'public.price_tier'::regtype
                 ))
                 or (dependency.classid = 'pg_class'::regclass and dependency.objid in (
                   'public.businesses'::regclass,
                   'public.locations'::regclass,
                   'public.business_memberships'::regclass,
                   'public.products'::regclass,
                   'public.bundles'::regclass,
                   'public.bundle_components'::regclass,
                    'public.product_images'::regclass,
                    'public.catalog_price_history'::regclass,
                    'public.inventory_positions'::regclass,
                    'public.stock_movements'::regclass,
                    'public.idempotency_records'::regclass,
                    'public.outbox_events'::regclass,
                    'public.stock_reservations'::regclass,
                    'public.returns'::regclass,
                    'public.return_items'::regclass,
                    'public.refund_requests'::regclass,
                    'public.refunds'::regclass,
                    'public.orders'::regclass,
                    'public.order_items'::regclass,
                    'public.payments'::regclass
                 ))
                 or (dependency.classid = 'pg_proc'::regclass and dependency.objid in (
                   'public.current_user_has_active_membership(uuid)'::regprocedure,
                   'public.current_user_has_any_business_role(uuid,public.business_membership_role[])'::regprocedure,
                   'public.current_user_is_business_creator(uuid)'::regprocedure,
                   'public.current_user_can_bootstrap_business(uuid)'::regprocedure,
                   'public.lock_catalog_product_for_commerce(uuid,uuid)'::regprocedure,
                   'public.lock_catalog_bundle_for_commerce(uuid,uuid)'::regprocedure,
                   'public.return_historical_components(uuid,uuid)'::regprocedure,
                   'public.sprint_4g_audit_operation_allowed(uuid,text)'::regprocedure
                 ))
               )
             ))::int as unexpected
      from pg_shdepend dependency
      join pg_roles role_info on role_info.oid = dependency.refobjid
      where dependency.refclassid = 'pg_authid'::regclass
        and dependency.deptype in ('o', 'a')
        and role_info.rolname = 'inventory_app'
    `;
    expect(dependencyAllowList).toEqual([{ total: 40, unexpected: 0 }]);

    const policyRoles = await database().sql`
      select count(*)::int as covered
      from pg_policy policy
      join pg_class table_info on table_info.oid = policy.polrelid
      join pg_namespace namespace_info on namespace_info.oid = table_info.relnamespace
      where namespace_info.nspname = 'public'
        and table_info.relname in ('businesses', 'locations', 'business_memberships')
        and exists (
          select 1 from unnest(policy.polroles) policy_role
          join pg_roles role_info on role_info.oid = policy_role
          where role_info.rolname = 'inventory_app'
        )
    `;
    expect(policyRoles[0]?.covered).toBe(11);
  });

  it("rejects direct destructive privileges and alternate SET-capable memberships on the runtime login", async () => {
    async function openCandidate(): Promise<void> {
      const candidate = await createVerifiedRuntimeDatabaseConnection(runtimeUrl, { max: 1 });
      await candidate.close();
    }

    await database().sql.unsafe(`grant truncate on public.businesses to ${runtimeRoleName}`);
    try {
      await expect(openCandidate()).rejects.toThrow("runtime role validation failed");
    } finally {
      await database().sql.unsafe(`revoke truncate on public.businesses from ${runtimeRoleName}`);
    }

    await database().sql.unsafe(`grant select on public.product_images to ${runtimeRoleName}`);
    try {
      await expect(openCandidate()).rejects.toThrow("runtime role validation failed");
    } finally {
      await database().sql.unsafe(`revoke select on public.product_images from ${runtimeRoleName}`);
    }

    await database().sql.unsafe(`grant select (sku) on public.products to ${runtimeRoleName}`);
    try {
      await expect(openCandidate()).rejects.toThrow("runtime role validation failed");
    } finally {
      await database().sql.unsafe(`revoke select (sku) on public.products from ${runtimeRoleName}`);
    }

    await database().sql.unsafe(`grant truncate on public.bundles to ${runtimeRoleName}`);
    try {
      await expect(openCandidate()).rejects.toThrow("runtime role validation failed");
    } finally {
      await database().sql.unsafe(`revoke truncate on public.bundles from ${runtimeRoleName}`);
    }

    const alternateRole = `inventory_runtime_alt_${randomUUID().replaceAll("-", "")}`;
    await database().sql.unsafe(`create role ${alternateRole} nologin noinherit bypassrls`);
    await database().sql.unsafe(`grant ${alternateRole} to ${runtimeRoleName} with inherit false, set true`);
    try {
      await expect(openCandidate()).rejects.toThrow("runtime role validation failed");
    } finally {
      await database().sql.unsafe(`revoke ${alternateRole} from ${runtimeRoleName}`);
      await database().sql.unsafe(`drop role ${alternateRole}`);
    }
  });

  it("atomically creates Business, OWNER membership, active Location, marker, and trusted context", async () => {
    const manager = new DrizzleTransactionManager(runtimeDatabase());
    const useCase = new BootstrapBusiness(
      { getActorId: async () => actorA },
      manager,
      new DrizzleOrganizationRepositoryFactory(),
    );

    const result = await useCase.execute({ businessName: "Bootstrap A", locationName: "Main" });
    createdBusinesses.push(result.businessId);
    expect(result.executionContext).toMatchObject({ actorId: actorA, businessId: result.businessId, locationId: result.locationId, role: "OWNER" });

    const rows = await database().sql`
      select b.id, b.created_by, b.bootstrap_completed_at,
             m.user_id, m.role, m.is_active,
             l.id as location_id, l.is_active as location_active
      from public.businesses b
      join public.business_memberships m on m.business_id = b.id
      join public.locations l on l.business_id = b.id
      where b.id = ${result.businessId}::uuid
    `;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: result.businessId, created_by: actorA, user_id: actorA, role: "OWNER", is_active: true, location_id: result.locationId, location_active: true });
    expect(rows[0]?.bootstrap_completed_at).toBeTruthy();
  });

  it("rolls back every bootstrap write when the Location step fails", async () => {
    const manager = new DrizzleTransactionManager(runtimeDatabase());
    let failedBusinessId = "";
    const factory = {
      forTransaction(transaction: Parameters<DrizzleOrganizationRepositoryFactory["forTransaction"]>[0]): OrganizationBootstrapRepository {
        const repository = new DrizzleOrganizationRepository(transaction);
        return {
          createBusiness: repository.createBusiness.bind(repository),
          createOwnerMembership: repository.createOwnerMembership.bind(repository),
          createActiveLocation: async (businessId: typeof foreignBusiness, _name: string) => {
            failedBusinessId = businessId;
            throw new Error("intentional mid-bootstrap failure");
          },
          findMembership: repository.findMembership.bind(repository),
          findLocation: repository.findLocation.bind(repository),
        };
      },
    };
    const useCase = new BootstrapBusiness({ getActorId: async () => actorA }, manager, factory);

    await expect(useCase.execute({ businessName: "Rollback A", locationName: "Main" })).rejects.toThrow("intentional mid-bootstrap failure");
    expect(failedBusinessId).toMatch(/^[0-9a-f-]{36}$/);
    createdBusinesses.push(failedBusinessId);
    const rows = await database().sql`select id from public.businesses where id = ${failedBusinessId}::uuid`;
    expect(rows).toHaveLength(0);
  });

  it("denies foreign tenant repository reads and ignores a forged command actor", async () => {
    const manager = new DrizzleTransactionManager(runtimeDatabase());
    const repositoryFactory = new DrizzleOrganizationRepositoryFactory();
    const foreign = await manager.withinActorTransaction(actorA, async (transaction) => {
      const repository = repositoryFactory.forTransaction(transaction);
      return {
        membership: await repository.findMembership(actorA, foreignBusiness),
        location: await repository.findLocation(foreignBusiness, foreignLocation),
      };
    });
    expect(foreign).toEqual({ membership: null, location: null });

    await expect(
      manager.withinActorTransaction(actorA, (transaction) =>
        transaction.query(
          "insert into public.locations (business_id, name, is_active) values ($1::uuid, 'Forged foreign location', false)",
          [foreignBusiness],
        ),
      ),
    ).rejects.toThrow(/row-level security/i);

    const useCase = new BootstrapBusiness({ getActorId: async () => actorA }, manager, repositoryFactory);
    const result = await useCase.execute({
      businessName: "Forged command actor",
      locationName: "Main",
      actorId: actorB,
      role: "CASHIER",
    } as never);
    createdBusinesses.push(result.businessId);
    const created = await database().sql`select created_by from public.businesses where id = ${result.businessId}::uuid`;
    expect(created).toEqual([{ created_by: actorA }]);
  });

  it("keeps actor claims transaction-local across pooled operations", async () => {
    const manager = new DrizzleTransactionManager(runtimeDatabase());
    const first = await manager.withinActorTransaction(actorA, async (transaction) => transaction.query("select current_user, current_setting('request.jwt.claim.sub', true) as actor"));
    const second = await manager.withinActorTransaction(actorB, async (transaction) => transaction.query("select current_user, current_setting('request.jwt.claim.sub', true) as actor"));
    expect(first).toEqual([{ current_user: "inventory_app", actor: actorA }]);
    expect(second).toEqual([{ current_user: "inventory_app", actor: actorB }]);

    const outside = await runtimeDatabase().sql`select current_user, current_setting('request.jwt.claim.sub', true) as actor`;
    expect(outside[0]?.current_user).toBe(runtimeRoleName);
    expect(outside[0]?.actor).toBeFalsy();
    expect(outside[0]?.actor).not.toBe(actorA);
    expect(outside[0]?.actor).not.toBe(actorB);
  });
});
