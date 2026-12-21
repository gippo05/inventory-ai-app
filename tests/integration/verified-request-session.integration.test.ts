import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";

import {
  createVerifiedRequestSession,
  withVerifiedRequestSession,
  type RequestBoundSupabaseClient,
  type VerifiedRequestSession,
  type VerifiedRequestSessionFactory,
} from "../../src/modules/organization";
import { createCatalogRequestRuntime, createCatalogRequestRuntimeFromSession } from "../../src/modules/catalog";
import { createInventoryRequestRuntime, createInventoryRequestRuntimeFromSession } from "../../src/modules/inventory";
import { createSalesRequestRuntime, createSalesRequestRuntimeFromSession } from "../../src/modules/sales";
import {
  loadComposedPosWorkspaceViewModel,
  loadComposedWholesaleWorkspaceViewModel,
  loadComposedInventoryWorkspaceViewModel,
} from "../../src/app/server/composed-workspace-queries";
import { asActorId, asBusinessId, asLocationId, type BusinessId, type LocationId } from "../../src/shared/primitives/identifiers";
import {
  createDatabaseConnection,
  LOCAL_DATABASE_URL,
  type DatabaseConnection,
} from "../../src/shared/infrastructure/database/client";

interface Counters { sessionCreates: number; authGetUserCalls: number; sessionCloses: number }

function tracker(): Counters {
  return { sessionCreates: 0, authGetUserCalls: 0, sessionCloses: 0 };
}

function countedSupabase(actorId: string, counters: Counters): RequestBoundSupabaseClient {
  // SAFETY: The provider only reads auth.getUser; the literal exposes exactly that surface.
  return Object.assign({} as RequestBoundSupabaseClient, {
    auth: {
      getUser: () => {
        counters.authGetUserCalls += 1;
        return Promise.resolve({ data: { user: { id: actorId } }, error: null });
      },
    },
  });
}

function countingSession(counters: Counters): VerifiedRequestSessionFactory {
  return (supabase, selection) => {
    counters.sessionCreates += 1;
    return createVerifiedRequestSession(supabase, selection).then((session) => ({
      ...session,
      close: () => {
        counters.sessionCloses += 1;
        return session.close();
      },
    }));
  };
}

let admin: DatabaseConnection | undefined;
let runtimeRoleName = "";
let runtimeUrl = "";
let savedAppDatabaseUrl: string | undefined;

const actorA1 = asActorId(randomUUID());
const actorA2 = asActorId(randomUUID());
const actorB1 = asActorId(randomUUID());
const businessA = asBusinessId(randomUUID());
const locationA = asLocationId(randomUUID());
const productA = randomUUID();
const businessB = asBusinessId(randomUUID());
const locationB = asLocationId(randomUUID());
const productB = randomUUID();
const selectionA = { businessId: businessA, locationId: locationA };
const selectionB = { businessId: businessB, locationId: locationB };

function database(): DatabaseConnection {
  if (!admin) throw new Error("Admin connection is not initialized");
  return admin;
}

async function seedTenant(businessId: BusinessId, locationId: LocationId, productId: string, actorId: string, role: string, sku: string, name: string, costMinor: number): Promise<void> {
  await database().sql.begin(async (client) => {
    await client.unsafe("select set_config('request.jwt.claim.sub', $1, true)", [actorId]);
    await client.unsafe("insert into public.businesses (id, name, created_by) values ($1::uuid, $2, $3::uuid)", [businessId, `${name} Business`, actorId]);
    await client.unsafe("insert into public.business_memberships (business_id, user_id, role, is_active) values ($1::uuid, $2::uuid, $3, true)", [businessId, actorId, role]);
    await client.unsafe("insert into public.locations (id, business_id, name, is_active) values ($1::uuid, $2::uuid, 'Primary Location', true)", [locationId, businessId]);
    await client.unsafe("insert into public.products (id, business_id, sku, sku_normalized, name, category, status, current_cost_minor, current_cost_currency, current_retail_price_minor, current_retail_price_currency) values ($1::uuid, $2::uuid, $3, $3, $4, 'General', 'ACTIVE', $5, 'PHP', $6, 'PHP')", [productId, businessId, sku, name, costMinor, costMinor + 500]);
    await client.unsafe("insert into public.inventory_positions (business_id, product_id, location_id, on_hand_quantity, reserved_quantity) values ($1::uuid, $2::uuid, $3::uuid, 7, 0)", [businessId, productId, locationId]);
  });
}

async function deleteTenantRows(businessId: BusinessId): Promise<void> {
  await database().sql`delete from public.stock_reservations where business_id = ${businessId}::uuid`;
  await database().sql`delete from public.outbox_events where business_id = ${businessId}::uuid`;
  await database().sql`delete from public.stock_movements where business_id = ${businessId}::uuid`;
  await database().sql`delete from public.idempotency_records where business_id = ${businessId}::uuid`;
  await database().sql`delete from public.inventory_positions where business_id = ${businessId}::uuid`;
  await database().sql`delete from public.businesses where id = ${businessId}::uuid`;
}

async function cleanup(): Promise<void> {
  if (!admin) return;
  await deleteTenantRows(businessA);
  await deleteTenantRows(businessB);
  await database().sql`delete from auth.users where id in (${actorA1}::uuid, ${actorA2}::uuid, ${actorB1}::uuid)`;
  if (runtimeRoleName) await database().sql.unsafe(`drop role if exists ${runtimeRoleName}`);
  await database().close();
  admin = undefined;
}

beforeAll(async () => {
  admin = createDatabaseConnection(undefined, { max: 1 });
  try {
    const migration = await database().sql`
      select to_regclass('public.products') as products,
             exists (select 1 from pg_roles where rolname = 'inventory_app') as application_role
    `;
    if (!migration[0]?.products || !migration[0]?.application_role) {
      throw new Error("Migrations are not applied. Run the orchestrator-owned db:reset first.");
    }
    await Promise.all([[actorA1, "a1"], [actorA2, "a2"], [actorB1, "b1"]].map(async ([actor, label]) => {
      await database().sql`
        insert into auth.users (id, aud, role, email, email_confirmed_at, created_at, updated_at, raw_app_meta_data, raw_user_meta_data)
        values (${actor}::uuid, 'authenticated', 'authenticated', ${`vrs-${label}-${actor}@example.test`}, now(), now(), now(), '{}'::jsonb, '{}'::jsonb)
      `;
    }));
    await seedTenant(businessA, locationA, productA, actorA1, "MANAGER", "vrs-a", "Product A", 4321);
    await database().sql`
      insert into public.business_memberships (business_id, user_id, role, is_active)
      values (${businessA}::uuid, ${actorA2}::uuid, 'CASHIER', true)
    `;
    await seedTenant(businessB, locationB, productB, actorB1, "OWNER", "vrs-b", "Product B", 9876);
    runtimeRoleName = `vrs_runtime_${randomUUID().replaceAll("-", "")}`;
    const password = randomUUID();
    await database().sql.unsafe(`create role ${runtimeRoleName} login nosuperuser nocreatedb nocreaterole noinherit noreplication nobypassrls password '${password}'`);
    await database().sql.unsafe(`grant inventory_app to ${runtimeRoleName} with inherit false, set true`);
    runtimeUrl = `postgresql://${runtimeRoleName}:${password}@127.0.0.1:54322/postgres`;
  } catch (error) {
    await cleanup();
    throw error;
  }
});

afterAll(cleanup);

beforeEach(() => {
  savedAppDatabaseUrl = process.env.APP_DATABASE_URL;
  process.env.APP_DATABASE_URL = runtimeUrl;
});

afterEach(() => {
  if (savedAppDatabaseUrl === undefined) delete process.env.APP_DATABASE_URL;
  else process.env.APP_DATABASE_URL = savedAppDatabaseUrl;
});

it("composes POS over one verified session for Manager and Cashier", async () => {
  const manager = tracker();
  const managerView = await loadComposedPosWorkspaceViewModel({
    supabase: countedSupabase(actorA1, manager),
    selection: selectionA,
    actorDisplayName: "Manager A",
    createSession: countingSession(manager),
  });
  expect(manager).toEqual({ sessionCreates: 1, authGetUserCalls: 1, sessionCloses: 1 });
  expect(managerView.items.map((item) => item.name)).toEqual(["Product A"]);
  expect(managerView.items[0]?.availableQuantity).toBe("7");
  expect(managerView.actor.roleLabel).toBe("Manager");
  expect(JSON.stringify(managerView)).not.toContain("4321");

  const cashier = tracker();
  const cashierView = await loadComposedPosWorkspaceViewModel({
    supabase: countedSupabase(actorA2, cashier),
    selection: selectionA,
    actorDisplayName: "Cashier A",
    createSession: countingSession(cashier),
  });
  expect(cashier).toEqual({ sessionCreates: 1, authGetUserCalls: 1, sessionCloses: 1 });
  expect(cashierView.actor.canApplyManualDiscount).toBe(false);
  expect(cashierView.items.map((item) => item.name)).toEqual(["Product A"]);
  expect(JSON.stringify(cashierView)).not.toContain("4321");
});

it("enforces the Wholesale capability with one session per request", async () => {
  const manager = tracker();
  const wholesale = await loadComposedWholesaleWorkspaceViewModel({
    supabase: countedSupabase(actorA1, manager),
    selection: selectionA,
    actorDisplayName: "Manager A",
    createSession: countingSession(manager),
  });
  expect(manager).toEqual({ sessionCreates: 1, authGetUserCalls: 1, sessionCloses: 1 });
  expect(wholesale.state).toBe("READY");
  expect(wholesale.items.map((item) => item.name)).toEqual(["Product A"]);

  const cashier = tracker();
  await expect(loadComposedWholesaleWorkspaceViewModel({
    supabase: countedSupabase(actorA2, cashier),
    selection: selectionA,
    actorDisplayName: "Cashier A",
    createSession: countingSession(cashier),
  })).rejects.toThrow("Wholesale management capability is required");
  expect(cashier).toEqual({ sessionCreates: 1, authGetUserCalls: 1, sessionCloses: 1 });
});

it("composes the Inventory workspace with the seeded stock snapshot", async () => {
  const counters = tracker();
  const viewModel = await loadComposedInventoryWorkspaceViewModel({
    supabase: countedSupabase(actorA1, counters),
    selection: selectionA,
    actorDisplayName: "Manager A",
    createSession: countingSession(counters),
  });
  expect(counters).toEqual({ sessionCreates: 1, authGetUserCalls: 1, sessionCloses: 1 });
  expect(viewModel.positions.map((position) => position.name)).toEqual(["Product A"]);
  expect(viewModel.positions[0]).toMatchObject({ onHand: "7", reserved: "0", available: "7" });
});

it("keeps borrowed multi-module runtimes usable and closes the shared session once", async () => {
  const counters = tracker();
  let session: VerifiedRequestSession | undefined;
  await withVerifiedRequestSession(countedSupabase(actorA1, counters), selectionA, async (active) => {
    session = active;
    const catalog = createCatalogRequestRuntimeFromSession(active);
    const inventory = createInventoryRequestRuntimeFromSession(active);
    const sales = createSalesRequestRuntimeFromSession(active);
    await Promise.all([catalog.close(), inventory.close(), sales.close()]);
    expect(await catalog.queries.listProducts(businessA)).toHaveLength(1);
    expect((await inventory.queries.snapshot(businessA, locationA)).positions).toHaveLength(1);
    expect(await sales.orders.listOrders({ businessId: businessA, locationId: locationA })).toMatchObject({ rows: [], totalRows: 0 });
  }, countingSession(counters));
  expect(counters.sessionCloses).toBe(1);
  await expect(session?.getExecutionContext()).rejects.toThrow("VerifiedRequestSession is closed");
  await expect(session?.transactions.withinActorTransaction(actorA1, () => Promise.resolve(1))).rejects.toThrow("VerifiedRequestSession is closed");
});

it("keeps standalone runtimes backward compatible with idempotent close", async () => {
  const counters = tracker();
  const supabase = countedSupabase(actorA1, counters);
  const catalog = await createCatalogRequestRuntime(supabase, selectionA);
  const catalogContext = await catalog.getExecutionContext();
  expect(await catalog.queries.listProducts(catalogContext.businessId)).toHaveLength(1);
  await catalog.close();
  await catalog.close();

  const inventory = await createInventoryRequestRuntime(supabase, selectionA);
  const inventoryContext = await inventory.getExecutionContext();
  expect((await inventory.queries.snapshot(inventoryContext.businessId, inventoryContext.locationId)).positions).toHaveLength(1);
  await inventory.close();
  await inventory.close();

  const sales = await createSalesRequestRuntime(supabase, selectionA);
  const salesContext = await sales.getExecutionContext();
  expect(await sales.orders.listOrders({ businessId: salesContext.businessId, locationId: salesContext.locationId })).toMatchObject({ rows: [], totalRows: 0 });
  await sales.close();
  await sales.close();
});

it("isolates concurrent composed requests per tenant", async () => {
  const managerA = tracker();
  const ownerB = tracker();
  const [viewA, viewB] = await Promise.all([
    loadComposedPosWorkspaceViewModel({
      supabase: countedSupabase(actorA1, managerA),
      selection: selectionA,
      actorDisplayName: "Manager A",
      createSession: countingSession(managerA),
    }),
    loadComposedPosWorkspaceViewModel({
      supabase: countedSupabase(actorB1, ownerB),
      selection: selectionB,
      actorDisplayName: "Owner B",
      createSession: countingSession(ownerB),
    }),
  ]);
  expect(viewA.items.map((item) => item.name)).toEqual(["Product A"]);
  expect(viewB.items.map((item) => item.name)).toEqual(["Product B"]);
  expect(managerA).toEqual({ sessionCreates: 1, authGetUserCalls: 1, sessionCloses: 1 });
  expect(ownerB).toEqual({ sessionCreates: 1, authGetUserCalls: 1, sessionCloses: 1 });
});

it("fails closed for unauthenticated, foreign membership, and superuser URLs", async () => {
  const anonymous = tracker();
  // SAFETY: The provider only reads auth.getUser; the literal exposes exactly that surface.
  const anonymousSupabase = Object.assign({} as RequestBoundSupabaseClient, {
    auth: {
      getUser: () => {
        anonymous.authGetUserCalls += 1;
        return Promise.resolve({ data: { user: null }, error: null });
      },
    },
  });
  await expect(withVerifiedRequestSession(anonymousSupabase, selectionA, (active) => active.getExecutionContext(), countingSession(anonymous))).rejects.toThrow("UNAUTHENTICATED");
  expect(anonymous).toEqual({ sessionCreates: 1, authGetUserCalls: 1, sessionCloses: 1 });

  const foreign = tracker();
  await expect(withVerifiedRequestSession(countedSupabase(actorB1, foreign), selectionA, (active) => active.getExecutionContext(), countingSession(foreign))).rejects.toThrow("MEMBERSHIP_NOT_FOUND");
  expect(foreign).toEqual({ sessionCreates: 1, authGetUserCalls: 1, sessionCloses: 1 });

  process.env.APP_DATABASE_URL = LOCAL_DATABASE_URL;
  await expect(createVerifiedRequestSession(countedSupabase(actorA1, tracker()), selectionA)).rejects.toThrow(/non-owner/u);
});
