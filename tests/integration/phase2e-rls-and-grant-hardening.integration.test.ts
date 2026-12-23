import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createDatabaseConnection, type DatabaseConnection } from "../../src/shared/infrastructure/database/client";

type RoleName = "authenticated" | "inventory_app";

let connection: DatabaseConnection | undefined;
let runtimeConnection: DatabaseConnection | undefined;
const creatorId = randomUUID();
const otherMemberId = randomUUID();
const businessId = randomUUID();
const runtimeRoleName = `phase2e_runtime_${randomUUID().replaceAll("-", "")}`;
const runtimePassword = randomUUID();

function database(): DatabaseConnection {
  if (!connection) throw new Error("Database connection is not initialized");
  return connection;
}

function runtimeDatabase(): DatabaseConnection {
  if (!runtimeConnection) throw new Error("Runtime database connection is not initialized");
  return runtimeConnection;
}

async function countVisibleBusinesses(role: RoleName, actorId: string): Promise<number> {
  const target = businessId;
  const scoped = role === "inventory_app" ? runtimeDatabase() : database();
  let count = 0;
  await scoped.sql.begin(async (client) => {
    await client.unsafe(`set local role ${role}`);
    await client.unsafe("select set_config('request.jwt.claim.sub', $1, true)", [actorId]);
    const rows = await client.unsafe("select id from public.businesses where id = $1::uuid", [target]);
    count = rows.length;
  });
  return count;
}

async function readPolicyRoles(): Promise<string> {
  const rows = await database().sql.unsafe(`
    select coalesce(string_agg(u.role_name, ',' order by u.role_name), '') as roles
    from pg_policies pp
    cross join unnest(pp.roles) as u(role_name)
    where pp.schemaname = 'public'
      and pp.tablename = 'businesses'
      and pp.policyname = 'businesses_select_active_member'
  `);
  return String(rows[0]?.roles ?? "");
}

async function readPolicyQual(): Promise<string> {
  const rows = await database().sql.unsafe(`
    select coalesce(pp.qual, '') as qual
    from pg_policies pp
    where pp.schemaname = 'public'
      and pp.tablename = 'businesses'
      and pp.policyname = 'businesses_select_active_member'
  `);
  return String(rows[0]?.qual ?? "");
}

async function readBootstrapCompletedAt(): Promise<string | null> {
  const rows = await database().sql`
    select bootstrap_completed_at from public.businesses where id = ${businessId}::uuid
  `;
  const value = rows[0]?.bootstrap_completed_at;
  if (value === null || value === undefined) return null;
  return String(value);
}

async function seedCashierMembership(): Promise<void> {
  await database().sql`
    insert into public.business_memberships (business_id, user_id, role)
    values (${businessId}::uuid, ${otherMemberId}::uuid, 'CASHIER')
  `;
}

beforeAll(async () => {
  connection = createDatabaseConnection();
  await connection.sql`
    insert into auth.users (id, aud, role, email, email_confirmed_at, created_at, updated_at, raw_app_meta_data, raw_user_meta_data)
    values
      (${creatorId}::uuid, 'authenticated', 'authenticated', ${`phase2e-creator-${creatorId}@example.test`}, now(), now(), now(), '{}'::jsonb, '{}'::jsonb),
      (${otherMemberId}::uuid, 'authenticated', 'authenticated', ${`phase2e-member-${otherMemberId}@example.test`}, now(), now(), now(), '{}'::jsonb, '{}'::jsonb)
    on conflict (id) do nothing
  `;
  await connection.sql`
    insert into public.businesses (id, name, created_by)
    values (${businessId}::uuid, 'Phase 2E Hardening Business', ${creatorId}::uuid)
  `;
  await database().sql.unsafe(
    `create role ${runtimeRoleName} login nosuperuser nocreatedb nocreaterole noinherit noreplication nobypassrls password '${runtimePassword}'`,
  );
  await database().sql.unsafe(`grant inventory_app to ${runtimeRoleName} with inherit false, set true`);
  runtimeConnection = createDatabaseConnection(
    `postgresql://${runtimeRoleName}:${runtimePassword}@127.0.0.1:54322/postgres`,
    { max: 2 },
  );
});

afterAll(async () => {
  if (!connection) return;
  if (runtimeConnection) await runtimeConnection.close();
  runtimeConnection = undefined;
  await database().sql.unsafe(`drop role if exists ${runtimeRoleName}`);
  await database().sql`delete from public.businesses where id = ${businessId}::uuid`;
  await database().sql`delete from public.business_memberships where business_id = ${businessId}::uuid`;
  await database().sql`delete from auth.users where id in (${creatorId}::uuid, ${otherMemberId}::uuid)`;
  await connection.close();
  connection = undefined;
});

describe("phase 2e policy catalog hardening", () => {
  it("keeps authenticated and inventory_app roles and uses the bootstrap helper", async () => {
    const roles = await readPolicyRoles();
    const qual = await readPolicyQual();
    expect(roles).toContain("authenticated");
    expect(roles).toContain("inventory_app");
    expect(qual).toContain("current_user_can_bootstrap_business(id)");
    expect(qual).not.toContain("membership.business_id = membership.id");
  });
});

describe("phase 2e behavioral and privilege controls", () => {
  it("shows the genuinely unbootstrapped business to its memberless creator only", async () => {
    expect(await countVisibleBusinesses("authenticated", creatorId)).toBe(1);
    expect(await countVisibleBusinesses("inventory_app", creatorId)).toBe(1);
    expect(await countVisibleBusinesses("authenticated", otherMemberId)).toBe(0);
    expect(await countVisibleBusinesses("inventory_app", otherMemberId)).toBe(0);
  });

  it("hides the business from the creator once a non-owner membership exists and shows it to the cashier", async () => {
    await seedCashierMembership();
    expect(await readBootstrapCompletedAt()).toBeNull();
    expect(await countVisibleBusinesses("authenticated", creatorId)).toBe(0);
    expect(await countVisibleBusinesses("inventory_app", creatorId)).toBe(0);
    expect(await countVisibleBusinesses("authenticated", otherMemberId)).toBe(1);
    expect(await countVisibleBusinesses("inventory_app", otherMemberId)).toBe(1);
  });

  it("grants no privileges on platform_health to anon, authenticated, or inventory_app", async () => {
    const rows = await database().sql.unsafe(`
      select r.role_name, p.priv
      from unnest(array['anon', 'authenticated', 'inventory_app']) as r(role_name)
      cross join unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) as p(priv)
      where has_table_privilege(r.role_name, 'public.platform_health', p.priv)
    `);
    expect(rows.length).toBe(0);
  });
});
