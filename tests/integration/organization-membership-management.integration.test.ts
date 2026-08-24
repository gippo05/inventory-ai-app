import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TransactionSql } from "postgres";

import {
  AddBusinessMembership,
  ChangeBusinessMembership,
  DeactivateBusinessMembership,
  DrizzleOrganizationRepositoryFactory,
  ListBusinessMemberships,
  type MembershipManagementRepository,
  type MembershipManagementRepositoryFactory,
} from "../../src/modules/organization";
import {
  createDatabaseConnection,
  createVerifiedRuntimeDatabaseConnection,
  type DatabaseConnection,
} from "../../src/shared/infrastructure/database/client";
import { DrizzleTransactionManager } from "../../src/shared/infrastructure/database/transaction-manager";
import type { ExecutionContext } from "../../src/shared/primitives/execution-context";
import {
  asActorId,
  asBusinessId,
  asLocationId,
  asMembershipId,
} from "../../src/shared/primitives/identifiers";
import type { TransactionContext } from "../../src/shared/primitives/transaction";

type QueryClient = TransactionSql;

describe("Organization membership management application and RLS", () => {
  let admin: DatabaseConnection | undefined;
  let runtime: DatabaseConnection | undefined;
  let runtimeRole = "";

  const ownerActor = asActorId(randomUUID());
  const managerActor = asActorId(randomUUID());
  const cashierActor = asActorId(randomUUID());
  const inactiveManagerActor = asActorId(randomUUID());
  const newManagerActor = asActorId(randomUUID());
  const newCashierActor = asActorId(randomUUID());
  const unusedActor = asActorId(randomUUID());
  const foreignOwnerActor = asActorId(randomUUID());
  const foreignCashierActor = asActorId(randomUUID());
  const actors = [
    ownerActor,
    managerActor,
    cashierActor,
    inactiveManagerActor,
    newManagerActor,
    newCashierActor,
    unusedActor,
    foreignOwnerActor,
    foreignCashierActor,
  ];

  const businessId = asBusinessId(randomUUID());
  const foreignBusinessId = asBusinessId(randomUUID());
  const locationId = asLocationId(randomUUID());
  let ownerMembershipId = asMembershipId(randomUUID());
  let managerMembershipId = asMembershipId(randomUUID());
  let cashierMembershipId = asMembershipId(randomUUID());
  let inactiveManagerMembershipId = asMembershipId(randomUUID());
  let foreignOwnerMembershipId = asMembershipId(randomUUID());

  function database(): DatabaseConnection {
    if (!admin) throw new Error("Membership integration admin DB unavailable");
    return admin;
  }

  function runtimeDatabase(): DatabaseConnection {
    if (!runtime) throw new Error("Membership integration runtime DB unavailable");
    return runtime;
  }

  async function asAuthenticated<T>(
    actorId: string,
    work: (client: QueryClient) => Promise<T>,
  ): Promise<T> {
    return database().sql.begin(async (client) => {
      await client.unsafe("set local role authenticated");
      await client.unsafe("select set_config('request.jwt.claim.sub', $1, true)", [actorId]);
      return work(client);
    }) as Promise<T>;
  }

  async function asFixtureActor<T>(
    actorId: string,
    work: (client: QueryClient) => Promise<T>,
  ): Promise<T> {
    return database().sql.begin(async (client) => {
      await client.unsafe("select set_config('request.jwt.claim.sub', $1, true)", [actorId]);
      return work(client);
    }) as Promise<T>;
  }

  async function asInventoryActor<T>(
    actorId: string,
    work: (client: QueryClient) => Promise<T>,
  ): Promise<T> {
    return runtimeDatabase().sql.begin(async (client) => {
      await client.unsafe("set local role inventory_app");
      await client.unsafe("select set_config('request.jwt.claim.sub', $1, true)", [actorId]);
      return work(client);
    }) as Promise<T>;
  }

  function context(
    actorId: typeof ownerActor,
    membershipId: typeof ownerMembershipId,
    role: "OWNER" | "MANAGER" | "CASHIER",
    tenant = businessId,
  ): ExecutionContext {
    return { actorId, businessId: tenant, locationId, membershipId, role };
  }

  function dependencies(
    executionContext: ExecutionContext,
    repositories: MembershipManagementRepositoryFactory = new DrizzleOrganizationRepositoryFactory(),
  ) {
    return {
      executionContexts: { getExecutionContext: async () => executionContext },
      transactions: new DrizzleTransactionManager(runtimeDatabase()),
      repositories,
    };
  }

  beforeAll(async () => {
    admin = createDatabaseConnection(undefined, { max: 4 });
    try {
      const migration = await admin.sql`
        select to_regprocedure('public.protect_business_membership_management()') as protection
      `;
      if (!migration[0]?.protection) {
        throw new Error("Sprint 1 membership-management migration is not applied");
      }

      for (const actor of actors) {
        await admin.sql`
          insert into auth.users (
            id, aud, role, email, email_confirmed_at, created_at, updated_at,
            raw_app_meta_data, raw_user_meta_data
          ) values (
            ${actor}::uuid, 'authenticated', 'authenticated',
            ${`membership-${actor}@example.test`}, now(), now(), now(), '{}'::jsonb, '{}'::jsonb
          )
        `;
      }

      await asFixtureActor(ownerActor, async (client) => {
        await client.unsafe(
          "insert into public.businesses (id, name, created_by) values ($1::uuid, 'Membership Business', $2::uuid)",
          [businessId, ownerActor],
        );
        const rows = await client.unsafe(
          `insert into public.business_memberships (business_id, user_id, role)
           values ($1::uuid, $2::uuid, 'OWNER') returning id`,
          [businessId, ownerActor],
        );
        ownerMembershipId = asMembershipId(String(rows[0]?.id));
        await client.unsafe(
          "insert into public.locations (id, business_id, name, is_active) values ($1::uuid, $2::uuid, 'Main', true)",
          [locationId, businessId],
        );
      });

      await asFixtureActor(ownerActor, async (client) => {
        const rows = await client.unsafe(
          `insert into public.business_memberships (business_id, user_id, role)
           values ($1::uuid, $2::uuid, 'MANAGER'), ($1::uuid, $3::uuid, 'CASHIER'),
                  ($1::uuid, $4::uuid, 'MANAGER')
           returning id, user_id`,
          [businessId, managerActor, cashierActor, inactiveManagerActor],
        );
        managerMembershipId = asMembershipId(String(rows.find((row) => row.user_id === managerActor)?.id));
        cashierMembershipId = asMembershipId(String(rows.find((row) => row.user_id === cashierActor)?.id));
        inactiveManagerMembershipId = asMembershipId(String(rows.find((row) => row.user_id === inactiveManagerActor)?.id));
        await client.unsafe(
          "update public.business_memberships set is_active = false where id = $1::uuid",
          [inactiveManagerMembershipId],
        );
      });

      await asFixtureActor(foreignOwnerActor, async (client) => {
        await client.unsafe(
          "insert into public.businesses (id, name, created_by) values ($1::uuid, 'Foreign Membership Business', $2::uuid)",
          [foreignBusinessId, foreignOwnerActor],
        );
        const rows = await client.unsafe(
          `insert into public.business_memberships (business_id, user_id, role)
           values ($1::uuid, $2::uuid, 'OWNER') returning id`,
          [foreignBusinessId, foreignOwnerActor],
        );
        foreignOwnerMembershipId = asMembershipId(String(rows[0]?.id));
      });
      await asFixtureActor(foreignOwnerActor, (client) => client.unsafe(
        `insert into public.business_memberships (business_id, user_id, role)
         values ($1::uuid, $2::uuid, 'CASHIER')`,
        [foreignBusinessId, foreignCashierActor],
      ).then(() => undefined));

      runtimeRole = `membership_runtime_${randomUUID().replaceAll("-", "")}`;
      const password = randomUUID();
      await admin.sql.unsafe(`create role ${runtimeRole} login nosuperuser nocreatedb nocreaterole noinherit noreplication nobypassrls password '${password}'`);
      await admin.sql.unsafe(`grant inventory_app to ${runtimeRole} with inherit false, set true`);
      runtime = await createVerifiedRuntimeDatabaseConnection(
        `postgresql://${runtimeRole}:${password}@127.0.0.1:54322/postgres`,
        { max: 4 },
      );
    } catch (error) {
      await runtime?.close();
      runtime = undefined;
      if (admin) {
        await admin.sql`delete from public.businesses where id in (${businessId}::uuid, ${foreignBusinessId}::uuid)`;
        await admin.sql`delete from auth.users where id in ${admin.sql(actors)}`;
        if (runtimeRole) await admin.sql.unsafe(`drop role if exists ${runtimeRole}`);
        await admin.close();
        admin = undefined;
      }
      throw new Error(`Membership integration setup failed: ${String(error)}`);
    }
  });

  afterAll(async () => {
    if (!admin) return;
    await runtime?.close();
    runtime = undefined;
    await admin.sql`delete from public.businesses where id in (${businessId}::uuid, ${foreignBusinessId}::uuid)`;
    await admin.sql`delete from auth.users where id in ${admin.sql(actors)}`;
    if (runtimeRole) await admin.sql.unsafe(`drop role if exists ${runtimeRole}`);
    await admin.close();
    admin = undefined;
  });

  it("lists the exact role-appropriate membership set", async () => {
    const ownerList = await new ListBusinessMemberships(
      dependencies(context(ownerActor, ownerMembershipId, "OWNER")),
    ).execute();
    expect(ownerList.map((membership) => membership.role).sort()).toEqual(["CASHIER", "MANAGER", "MANAGER", "OWNER"]);

    const managerList = await new ListBusinessMemberships(
      dependencies(context(managerActor, managerMembershipId, "MANAGER")),
    ).execute();
    expect(managerList).toHaveLength(1);
    expect(managerList[0]).toMatchObject({ actorId: cashierActor, role: "CASHIER" });

    await expect(new ListBusinessMemberships(
      dependencies(context(cashierActor, cashierMembershipId, "CASHIER")),
    ).execute()).rejects.toMatchObject({ code: "NOT_AUTHORIZED" });
  });

  it("supports Owner Manager/Cashier changes and Manager Cashier-only changes", async () => {
    const addedManager = await new AddBusinessMembership(
      dependencies(context(ownerActor, ownerMembershipId, "OWNER")),
    ).execute({ targetActorId: newManagerActor, role: "MANAGER" });
    expect(addedManager).toMatchObject({ actorId: newManagerActor, role: "MANAGER", isActive: true });

    const addedCashier = await new AddBusinessMembership(
      dependencies(context(managerActor, managerMembershipId, "MANAGER")),
    ).execute({ targetActorId: newCashierActor, role: "CASHIER" });
    expect(addedCashier).toMatchObject({ actorId: newCashierActor, role: "CASHIER", isActive: true });

    const deactivated = await new DeactivateBusinessMembership(
      dependencies(context(managerActor, managerMembershipId, "MANAGER")),
    ).execute({ membershipId: addedCashier.id });
    expect(deactivated.isActive).toBe(false);

    const changed = await new ChangeBusinessMembership(
      dependencies(context(ownerActor, ownerMembershipId, "OWNER")),
    ).execute({ membershipId: addedManager.id, role: "CASHIER", isActive: false });
    expect(changed).toMatchObject({ role: "CASHIER", isActive: false });
  });

  it("returns typed denied, conflict, missing-user, not-found, and inactive-actor errors", async () => {
    const managerUseCase = new AddBusinessMembership(
      dependencies(context(managerActor, managerMembershipId, "MANAGER")),
    );
    await expect(managerUseCase.execute({ targetActorId: unusedActor, role: "MANAGER" }))
      .rejects.toMatchObject({ code: "NOT_AUTHORIZED" });

    const ownerUseCase = new AddBusinessMembership(
      dependencies(context(ownerActor, ownerMembershipId, "OWNER")),
    );
    await expect(ownerUseCase.execute({ targetActorId: cashierActor, role: "CASHIER" }))
      .rejects.toMatchObject({ code: "MEMBERSHIP_CONFLICT" });
    await expect(ownerUseCase.execute({ targetActorId: asActorId(randomUUID()), role: "CASHIER" }))
      .rejects.toMatchObject({ code: "TARGET_USER_NOT_FOUND" });

    await expect(new ChangeBusinessMembership(
      dependencies(context(ownerActor, ownerMembershipId, "OWNER")),
    ).execute({ membershipId: foreignOwnerMembershipId, isActive: false }))
      .rejects.toMatchObject({ code: "MEMBERSHIP_NOT_FOUND" });

    await expect(new AddBusinessMembership(
      dependencies(context(inactiveManagerActor, inactiveManagerMembershipId, "MANAGER")),
    ).execute({ targetActorId: unusedActor, role: "CASHIER" }))
      .rejects.toMatchObject({ code: "NOT_AUTHORIZED" });

    const forgedRole = context(managerActor, managerMembershipId, "OWNER");
    await expect(new AddBusinessMembership(dependencies(forgedRole)).execute({ targetActorId: unusedActor, role: "MANAGER" }))
      .rejects.toMatchObject({ code: "NOT_AUTHORIZED" });
  });

  it("independently enforces immutable Owner/identity and direct-DML role boundaries", async () => {
    const privileges = await database().sql`
      select
        has_table_privilege('authenticated', 'public.business_memberships', 'SELECT') as browser_select,
        has_table_privilege('authenticated', 'public.business_memberships', 'INSERT') as browser_insert,
        has_table_privilege('authenticated', 'public.business_memberships', 'UPDATE') as browser_update,
        has_table_privilege('authenticated', 'public.business_memberships', 'DELETE') as browser_delete,
        has_table_privilege('inventory_app', 'public.business_memberships', 'INSERT') as runtime_insert,
        has_table_privilege('inventory_app', 'public.business_memberships', 'UPDATE') as runtime_update,
        has_table_privilege('inventory_app', 'public.business_memberships', 'DELETE') as runtime_delete
    `;
    expect(privileges).toEqual([{
      browser_select: true,
      browser_insert: false,
      browser_update: false,
      browser_delete: false,
      runtime_insert: true,
      runtime_update: true,
      runtime_delete: false,
    }]);

    await expect(asAuthenticated(ownerActor, (client) => client.unsafe(
      `insert into public.business_memberships (business_id, user_id, role)
       values ($1::uuid, $2::uuid, 'CASHIER')`,
      [businessId, unusedActor],
    ).then(() => undefined))).rejects.toThrow(/permission denied/i);
    await expect(asInventoryActor(ownerActor, (client) => client.unsafe(
      `insert into public.business_memberships (business_id, user_id, role)
       values ($1::uuid, $2::uuid, 'OWNER')`,
      [businessId, unusedActor],
    ).then(() => undefined))).rejects.toThrow(/OWNER membership is immutable/i);

    await expect(asAuthenticated(ownerActor, (client) => client.unsafe(
      "delete from public.business_memberships where id = $1::uuid",
      [cashierMembershipId],
    ).then(() => undefined))).rejects.toThrow(/permission denied/i);

    await expect(database().sql`
      update public.business_memberships set is_active = false where id = ${ownerMembershipId}::uuid
    `).rejects.toThrow(/OWNER membership is immutable/i);
    await expect(database().sql`
      update public.business_memberships set user_id = ${unusedActor}::uuid where id = ${cashierMembershipId}::uuid
    `).rejects.toThrow(/Membership identity is immutable/i);

    await asInventoryActor(managerActor, async (client) => {
      const managerRows = await client.unsafe(
        "update public.business_memberships set is_active = false where id = $1::uuid returning id",
        [inactiveManagerMembershipId],
      );
      expect(managerRows).toHaveLength(0);

      const cashierRows = await client.unsafe(
        "update public.business_memberships set is_active = false where id = $1::uuid returning id, is_active",
        [cashierMembershipId],
      );
      expect(cashierRows).toEqual([{ id: cashierMembershipId, is_active: false }]);
      const restoredRows = await client.unsafe(
        "update public.business_memberships set is_active = true where id = $1::uuid returning id, is_active",
        [cashierMembershipId],
      );
      expect(restoredRows).toEqual([{ id: cashierMembershipId, is_active: true }]);
    });
    await expect(asInventoryActor(managerActor, (client) => client.unsafe(
      "update public.business_memberships set role = 'MANAGER' where id = $1::uuid",
      [cashierMembershipId],
    ).then(() => undefined))).rejects.toThrow(/row-level security/i);

    await asInventoryActor(foreignOwnerActor, async (client) => {
      const rows = await client.unsafe(
        "update public.business_memberships set is_active = false where id = $1::uuid returning id",
        [cashierMembershipId],
      );
      expect(rows).toHaveLength(0);
    });
    await asAuthenticated(cashierActor, async (client) => {
      const rows = await client.unsafe(
        "select user_id from public.business_memberships where business_id = $1::uuid",
        [businessId],
      );
      expect(rows).toEqual([{ user_id: cashierActor }]);
    });

    const triggerSecurity = await database().sql`
      select procedure.prosecdef, procedure.proconfig,
             coalesce(bool_or(privilege.grantee <> procedure.proowner), false) as has_nonowner_execute
      from pg_proc procedure
      left join lateral aclexplode(procedure.proacl) privilege on true
      where procedure.oid = 'public.protect_business_membership_management()'::regprocedure
      group by procedure.oid
    `;
    expect(triggerSecurity).toEqual([{
      prosecdef: true,
      proconfig: ["search_path=public, auth, pg_temp"],
      has_nonowner_execute: false,
    }]);
  });

  it("rolls back a mutation when repository work fails after its UPDATE", async () => {
    const baseFactory = new DrizzleOrganizationRepositoryFactory();
    const rollbackFactory = {
      forTransaction(transaction: TransactionContext): MembershipManagementRepository {
        const base = baseFactory.forTransaction(transaction);
        return {
          findMembershipById: (tenant, membership) => base.findMembershipById(tenant, membership),
          findActorMembership: (tenant, actor) => base.findActorMembership(tenant, actor),
          listMemberships: (tenant) => base.listMemberships(tenant),
          addMembership: (tenant, actor, role) => base.addMembership(tenant, actor, role),
          updateMembership: async (tenant, membership, changes) => {
            await base.updateMembership(tenant, membership, changes);
            throw new Error("synthetic post-update failure");
          },
        };
      },
    };
    await expect(new ChangeBusinessMembership(
      dependencies(context(ownerActor, ownerMembershipId, "OWNER"), rollbackFactory),
    ).execute({ membershipId: cashierMembershipId, isActive: false }))
      .rejects.toMatchObject({ code: "PERSISTENCE_FAILED" });
    const persisted = await database().sql`
      select is_active from public.business_memberships where id = ${cashierMembershipId}::uuid
    `;
    expect(persisted).toEqual([{ is_active: true }]);
  });
});
