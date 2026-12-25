import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TransactionSql } from "postgres";

import { createDatabaseConnection, type DatabaseConnection } from "../../src/shared/infrastructure/database/client";

type QueryClient = TransactionSql;

interface IdRow {
  readonly id: string;
}

function readReturnedId(rows: readonly IdRow[]): string {
  return String(rows[0]?.id ?? "");
}

describe("organization tenant isolation and RLS", () => {
  let connection: DatabaseConnection | undefined;
  const actorA = randomUUID();
  const actorB = randomUUID();
  const managerActor = randomUUID();
  const inactiveActor = randomUUID();
  const cashierActor = randomUUID();
  const businessA = randomUUID();
  const businessB = randomUUID();
  const locationA = randomUUID();
  const locationB = randomUUID();
  let cashierMembership = "";
  let bootstrapBusinessId: string | undefined;

  function database(): DatabaseConnection {
    if (!connection) throw new Error("Database connection is not initialized");
    return connection;
  }

  async function asAuthenticated<T>(actorId: string, work: (client: QueryClient) => Promise<T>): Promise<T> {
    if (!connection) throw new Error("Database connection is not initialized");
    let result!: T;
    await connection.sql.begin(async (client) => {
      await client.unsafe("set local role authenticated");
      await client.unsafe("select set_config('request.jwt.claim.sub', $1, true)", [actorId]);
      result = await work(client);
    });
    return result;
  }

  async function asFixtureActor<T>(actorId: string, work: (client: QueryClient) => Promise<T>): Promise<T> {
    if (!connection) throw new Error("Database connection is not initialized");
    let result!: T;
    await connection.sql.begin(async (client) => {
      await client.unsafe("select set_config('request.jwt.claim.sub', $1, true)", [actorId]);
      result = await work(client);
    });
    return result;
  }

  beforeAll(async () => {
    connection = createDatabaseConnection();
    try {
      await connection.sql`select 1`;
      const migration = await connection.sql`
        select to_regclass('public.businesses') as businesses,
               to_regclass('public.locations') as locations,
               to_regclass('public.business_memberships') as memberships
      `;
      if (!migration[0]?.businesses || !migration[0]?.locations || !migration[0]?.memberships) {
        throw new Error("Sprint 1 organization migration is not applied. Run npm run db:reset first.");
      }

      for (const [id, email] of [
        [actorA, `rls-owner-a-${actorA}@example.test`],
        [actorB, `rls-owner-b-${actorB}@example.test`],
        [managerActor, `rls-manager-${managerActor}@example.test`],
        [inactiveActor, `rls-inactive-${inactiveActor}@example.test`],
        [cashierActor, `rls-cashier-${cashierActor}@example.test`],
      ]) {
        await connection.sql`
          insert into auth.users (id, aud, role, email, email_confirmed_at, created_at, updated_at, raw_app_meta_data, raw_user_meta_data)
          values (${id}::uuid, 'authenticated', 'authenticated', ${email}, now(), now(), now(), '{}'::jsonb, '{}'::jsonb)
          on conflict (id) do nothing
        `;
      }

      await asFixtureActor(actorA, async (client) => {
        await client.unsafe(
          "insert into public.businesses (id, name, created_by) values ($1::uuid, 'Business A', $2::uuid)",
          [businessA, actorA],
        );
        await client.unsafe(
          "insert into public.business_memberships (business_id, user_id, role) values ($1::uuid, $2::uuid, 'OWNER')",
          [businessA, actorA],
        );
        await client.unsafe(
          "insert into public.locations (id, business_id, name) values ($1::uuid, $2::uuid, 'Location A')",
          [locationA, businessA],
        );
        await client.unsafe(
          `insert into public.business_memberships (business_id, user_id, role, is_active)
           values ($1::uuid, $2::uuid, 'MANAGER', true), ($1::uuid, $3::uuid, 'CASHIER', true)`,
          [businessA, managerActor, cashierActor],
        );
      });
      await asFixtureActor(actorB, async (client) => {
        await client.unsafe(
          "insert into public.businesses (id, name, created_by) values ($1::uuid, 'Business B', $2::uuid)",
          [businessB, actorB],
        );
        await client.unsafe(
          "insert into public.business_memberships (business_id, user_id, role) values ($1::uuid, $2::uuid, 'OWNER')",
          [businessB, actorB],
        );
        await client.unsafe(
          "insert into public.locations (id, business_id, name) values ($1::uuid, $2::uuid, 'Location B')",
          [locationB, businessB],
        );
        await client.unsafe(
          "insert into public.business_memberships (business_id, user_id, role, is_active) values ($1::uuid, $2::uuid, 'CASHIER', false)",
          [businessB, inactiveActor],
        );
      });
      const membership = await connection.sql`
        select id from public.business_memberships
        where business_id = ${businessA}::uuid and user_id = ${cashierActor}::uuid
      `;
      cashierMembership = String(membership[0]?.id ?? "");
    } catch (error) {
      await connection.close();
      connection = undefined;
      throw new Error(`Local PostgreSQL organization RLS setup failed: ${String(error)}`, { cause: error });
    }
  });

  afterAll(async () => {
    if (!connection) return;
    if (bootstrapBusinessId) {
      await connection.sql`delete from public.businesses where id = ${bootstrapBusinessId}::uuid`;
    }
    await connection.sql`delete from public.businesses where id in (${businessA}::uuid, ${businessB}::uuid)`;
    await connection.sql`delete from auth.users where id in (${actorA}::uuid, ${actorB}::uuid, ${managerActor}::uuid, ${inactiveActor}::uuid, ${cashierActor}::uuid)`;
    await connection.close();
    connection = undefined;
  });

  it("allows Business A to read only A and cannot mutate Business B", async () => {
    const visible = await asAuthenticated(actorA, (client) =>
      client.unsafe("select id from public.businesses order by id"),
    );
    expect(visible.map((row) => row.id)).toEqual([businessA]);

    await asAuthenticated(actorA, async (client) => {
      await client.unsafe("update public.businesses set name = 'forged' where id = $1::uuid", [businessB]);
      await client.unsafe("delete from public.locations where id = $1::uuid", [locationB]);
    });

    const untouched = await database().sql`
      select b.name as business_name, l.name as location_name
      from public.businesses b cross join public.locations l
      where b.id = ${businessB}::uuid and l.id = ${locationB}::uuid
    `;
    expect(untouched).toEqual([{ business_name: "Business B", location_name: "Location B" }]);

    await expect(
      asAuthenticated(actorA, (client) =>
        client.unsafe(
          "insert into public.locations (business_id, name, is_active) values ($1::uuid, 'Duplicate active', true)",
          [businessA],
        ),
      ),
    ).rejects.toThrow(/locations_one_active_per_business/iu);
  });

  it("does not let a forged business ID or foreign location widen the actor scope", async () => {
    const forged = await asAuthenticated(actorA, async (client) => ({
      businesses: await client.unsafe("select id from public.businesses where id = $1::uuid", [businessB]),
      locations: await client.unsafe("select id from public.locations where business_id = $1::uuid", [businessB]),
    }));
    expect(forged.businesses).toHaveLength(0);
    expect(forged.locations).toHaveLength(0);
  });

  it("denies inactive membership all tenant reads", async () => {
    const visible = await asAuthenticated(inactiveActor, async (client) => ({
      businesses: await client.unsafe("select id from public.businesses"),
      locations: await client.unsafe("select id from public.locations"),
      memberships: await client.unsafe("select id from public.business_memberships"),
    }));
    expect(visible.businesses).toHaveLength(0);
    expect(visible.locations).toHaveLength(0);
    expect(visible.memberships).toHaveLength(0);

    await expect(
      asAuthenticated(inactiveActor, (client) =>
        client.unsafe(
          "insert into public.locations (business_id, name, is_active) values ($1::uuid, 'Inactive attempt', false)",
          [businessB],
        ),
      ),
    ).rejects.toThrow(/row-level security policy for table "locations"/iu);
    await expect(asAuthenticated(inactiveActor, async (client) => {
      await client.unsafe(
        "update public.business_memberships set role = 'OWNER' where business_id = $1::uuid and user_id = $2::uuid",
        [businessB, inactiveActor],
      );
    })).rejects.toThrow(/permission denied/iu);
    const unchanged = await database().sql`
      select role, is_active from public.business_memberships
      where business_id = ${businessB}::uuid and user_id = ${inactiveActor}::uuid
    `;
    expect(unchanged).toEqual([{ role: "CASHIER", is_active: false }]);
  });

  it("keeps Cashier reads narrow and blocks organization/location mutation", async () => {
    const visible = await asAuthenticated(cashierActor, async (client) => ({
      businesses: await client.unsafe("select id from public.businesses"),
      memberships: await client.unsafe("select id from public.business_memberships where business_id = $1::uuid", [businessA]),
    }));
    expect(visible.businesses.map((row) => row.id)).toEqual([businessA]);
    expect(visible.memberships.map((row) => row.id)).toEqual([cashierMembership]);

    await expect(
      asAuthenticated(cashierActor, (client) =>
        client.unsafe(
          "insert into public.locations (business_id, name, is_active) values ($1::uuid, 'Cashier attempt', false)",
          [businessA],
        ),
      ),
    ).rejects.toThrow(/row-level security policy for table "locations"/iu);

    await asAuthenticated(cashierActor, (client) =>
      client.unsafe("update public.businesses set name = 'Cashier attempt' where id = $1::uuid", [businessA]));
    await expect(asAuthenticated(cashierActor, async (client) => {
      await client.unsafe(
        "update public.business_memberships set role = 'OWNER' where id = $1::uuid",
        [cashierMembership],
      );
    })).rejects.toThrow(/permission denied/iu);
    const unchanged = await database().sql`select name from public.businesses where id = ${businessA}::uuid`;
    expect(unchanged).toEqual([{ name: "Business A" }]);
    const unchangedMembership = await database().sql`
      select role from public.business_memberships where id = ${cashierMembership}::uuid
    `;
    expect(unchangedMembership).toEqual([{ role: "CASHIER" }]);
    await expect(
      asAuthenticated(cashierActor, (client) =>
        client.unsafe(
          "insert into public.business_memberships (business_id, user_id, role) values ($1::uuid, $2::uuid, 'CASHIER')",
          [businessA, actorB],
        ),
      ),
    ).rejects.toThrow(/permission denied for table business_memberships/iu);
  });

  it("does not let a Manager alter Owner or Manager membership rows", async () => {
    await expect(asAuthenticated(managerActor, async (client) => {
      await client.unsafe(
        "update public.business_memberships set role = 'CASHIER' where business_id = $1::uuid and user_id = $2::uuid",
        [businessA, actorA],
      );
    })).rejects.toThrow(/permission denied/iu);
    await expect(asAuthenticated(managerActor, async (client) => {
      await client.unsafe(
        "update public.business_memberships set is_active = false where business_id = $1::uuid and user_id = $2::uuid",
        [businessA, managerActor],
      );
    })).rejects.toThrow(/permission denied/iu);

    const unchanged = await database().sql`
      select user_id, role, is_active
      from public.business_memberships
      where business_id = ${businessA}::uuid and user_id in (${actorA}::uuid, ${managerActor}::uuid)
      order by user_id
    `;
    expect(unchanged).toHaveLength(2);
    expect(unchanged).toEqual(expect.arrayContaining([
      { user_id: actorA, role: "OWNER", is_active: true },
      { user_id: managerActor, role: "MANAGER", is_active: true },
    ]));

    await expect(
      asAuthenticated(managerActor, (client) =>
        client.unsafe(
          "insert into public.business_memberships (business_id, user_id, role) values ($1::uuid, $2::uuid, 'MANAGER')",
          [businessA, actorB],
        ),
      ),
    ).rejects.toThrow(/permission denied for table business_memberships/iu);
    await expect(asAuthenticated(managerActor, async (client) => {
      await client.unsafe(
        "delete from public.business_memberships where business_id = $1::uuid and user_id = $2::uuid",
        [businessA, actorA],
      );
    })).rejects.toThrow(/permission denied/iu);
    const ownerStillPresent = await database().sql`
      select role from public.business_memberships
      where business_id = ${businessA}::uuid and user_id = ${actorA}::uuid
    `;
    expect(ownerStillPresent).toEqual([{ role: "OWNER" }]);
  });

  it("grants only authenticated CRUD and denies anon/privileged table ACLs", async () => {
    const privileges = await database().sql`
      select
        has_table_privilege('anon', 'public.businesses', 'SELECT') as anon_select,
        has_table_privilege('authenticated', 'public.businesses', 'SELECT') as authenticated_select,
        has_table_privilege('authenticated', 'public.businesses', 'TRUNCATE') as authenticated_truncate,
        has_table_privilege('authenticated', 'public.businesses', 'REFERENCES') as authenticated_references,
        has_table_privilege('authenticated', 'public.businesses', 'TRIGGER') as authenticated_trigger
    `;
    expect(privileges).toEqual([{
      anon_select: false,
      authenticated_select: true,
      authenticated_truncate: false,
      authenticated_references: false,
      authenticated_trigger: false,
      }]);

    const defaults = await database().sql`
      select count(*) filter (where pg_get_userbyid(acl.grantee) = 'anon') as unexpected_anon_default,
             count(*) filter (where pg_get_userbyid(acl.grantee) = 'authenticated') as unexpected_authenticated_default
      from pg_default_acl defaults
      cross join lateral aclexplode(coalesce(defaults.defaclacl, '{}'::aclitem[])) acl
      where defaults.defaclrole = (select oid from pg_roles where rolname = current_user)
        and defaults.defaclnamespace = 'public'::regnamespace
        and defaults.defaclobjtype = 'r'
    `;
    expect(defaults).toEqual([{ unexpected_anon_default: "0", unexpected_authenticated_default: "0" }]);

    const helperSecurity = await database().sql`
      select p.proname,
             p.prosecdef as security_definer,
             p.proconfig::text as configuration,
             has_function_privilege('anon', p.oid, 'EXECUTE') as anon_execute,
             has_function_privilege('authenticated', p.oid, 'EXECUTE') as authenticated_execute
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public'
        and p.proname in ('current_user_has_active_membership', 'current_user_has_any_business_role', 'current_user_is_business_creator', 'current_user_can_bootstrap_business')
      order by p.proname
    `;
    expect(helperSecurity).toHaveLength(4);
    for (const helper of helperSecurity) {
      expect(helper.security_definer).toBe(true);
      expect(helper.configuration).toContain("search_path=public, auth, pg_temp");
      expect(helper.anon_execute).toBe(false);
      expect(helper.authenticated_execute).toBe(true);
    }

    const triggerSecurity = await database().sql`
      select p.proname,
             has_function_privilege('anon', p.oid, 'EXECUTE') as anon_execute,
             has_function_privilege('authenticated', p.oid, 'EXECUTE') as authenticated_execute
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public'
        and p.proname in ('mark_business_bootstrap_completed', 'protect_business_bootstrap_marker')
      order by p.proname
    `;
    expect(triggerSecurity).toEqual([
      { proname: "mark_business_bootstrap_completed", anon_execute: false, authenticated_execute: false },
      { proname: "protect_business_bootstrap_marker", anon_execute: false, authenticated_execute: false },
    ]);

    await expect(
      asAuthenticated(actorA, (client) => client.unsafe("truncate table public.locations")),
    ).rejects.toThrow(/permission denied for table locations/iu);
  });

  it("allows two-step creator bootstrap once and keeps the initial Owner immutable", async () => {
    const created = await asAuthenticated(actorB, (client) =>
      client.unsafe<IdRow[]>("insert into public.businesses (name) values ('Bootstrap Business') returning id"),
    );
    const createdBusinessId = readReturnedId(created);
    bootstrapBusinessId = createdBusinessId;
    expect(createdBusinessId).toMatch(/^[0-9a-f-]{36}$/u);

    await expect(asAuthenticated(actorB, (client) =>
      client.unsafe(
        "insert into public.business_memberships (business_id, user_id, role) values ($1::uuid, $2::uuid, 'OWNER')",
        [createdBusinessId, actorB],
      ),
    )).rejects.toThrow(/permission denied/iu);
    await asFixtureActor(actorB, (client) =>
      client.unsafe(
        "insert into public.business_memberships (business_id, user_id, role) values ($1::uuid, $2::uuid, 'OWNER')",
        [createdBusinessId, actorB],
      ));
    const visibleAfterMembership = await asAuthenticated(actorB, (client) =>
      client.unsafe("select id from public.businesses where id = $1::uuid", [createdBusinessId]),
    );
    expect(visibleAfterMembership.map((row) => row.id)).toEqual([createdBusinessId]);

    const markerAfterBootstrap = await database().sql`
      select bootstrap_completed_at from public.businesses where id = ${createdBusinessId}::uuid
    `;
    expect(markerAfterBootstrap[0]?.bootstrap_completed_at).toBeTruthy();

    await expect(
      asAuthenticated(actorB, (client) =>
        client.unsafe(
          "update public.businesses set bootstrap_completed_at = null where id = $1::uuid",
          [createdBusinessId],
        ),
      ),
    ).rejects.toThrow(/bootstrap_completed_at is immutable/iu);
    await expect(
      asAuthenticated(actorB, (client) =>
        client.unsafe(
          "update public.businesses set bootstrap_completed_at = now() where id = $1::uuid",
          [createdBusinessId],
        ),
      ),
    ).rejects.toThrow(/bootstrap_completed_at is immutable/iu);

    await expect(asAuthenticated(actorA, (client) =>
      client.unsafe(
        "delete from public.business_memberships where business_id = $1::uuid and user_id = $2::uuid",
        [businessA, actorA],
      ),
    )).rejects.toThrow(/permission denied/iu);
    await expect(asAuthenticated(actorB, (client) =>
      client.unsafe(
        "delete from public.business_memberships where business_id = $1::uuid and user_id = $2::uuid",
        [createdBusinessId, actorB],
      ),
    )).rejects.toThrow(/permission denied/iu);

    const visibleAfterDeleteAttempt = await asAuthenticated(actorB, (client) =>
      client.unsafe("select id from public.businesses where id = $1::uuid", [createdBusinessId]),
    );
    expect(visibleAfterDeleteAttempt.map((row) => row.id)).toEqual([createdBusinessId]);
    await expect(
      asAuthenticated(actorB, (client) =>
        client.unsafe(
          "insert into public.business_memberships (business_id, user_id, role) values ($1::uuid, $2::uuid, 'OWNER')",
          [createdBusinessId, actorB],
        ),
      ),
    ).rejects.toThrow(/permission denied for table business_memberships/iu);

    const markerAfterDeleteAttempt = await database().sql`
      select bootstrap_completed_at from public.businesses where id = ${createdBusinessId}::uuid
    `;
    expect(markerAfterDeleteAttempt[0]?.bootstrap_completed_at).toBeTruthy();
  });
});
