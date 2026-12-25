import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TransactionSql } from "postgres";

import {
  AdjustStock,
  ConsumeStock,
  DrizzleInventoryRepositoryFactory,
  ReceiveStock,
  ReleaseStock,
  ReserveBundleStock,
  ReserveStock,
  InventoryQueryService,
  type AdjustStockCommand,
  type ConsumeStockCommand,
  type ReceiveStockCommand,
  type ReleaseStockCommand,
  type ReserveBundleCommand,
  type ReserveStockCommand,
} from "../../src/modules/inventory";
import {
  asBundleId,
  asProductId,
  CatalogQueryService,
  DrizzleCatalogRepositoryFactory,
} from "../../src/modules/catalog";
import { createInventoryWorkspaceViewModel } from "../../src/app/presentation/inventory/inventory-view-model-adapter";

function expectedPooledOnHand(role: "OWNER" | "MANAGER"): bigint {
  return role === "OWNER" ? BigInt(1) : BigInt(2);
}
import {
  asActorId,
  asBusinessId,
  asLocationId,
  asMembershipId,
} from "../../src/shared/primitives/identifiers";
import type { ExecutionContext } from "../../src/shared/primitives/execution-context";
import {
  createDatabaseConnection,
  createVerifiedRuntimeDatabaseConnection,
  type DatabaseConnection,
} from "../../src/shared/infrastructure/database/client";
import { DrizzleTransactionManager } from "../../src/shared/infrastructure/database/transaction-manager";

class RollbackProbe extends Error {}

describe("Sprint 2 independent adversarial PostgreSQL QA", () => {
  let admin: DatabaseConnection | undefined;
  let runtime: DatabaseConnection | undefined;
  let runtimeRoleName = "";

  const actorId = asActorId(randomUUID());
  const ownerActorId = asActorId(randomUUID());
  const cashierActorId = asActorId(randomUUID());
  const businessId = asBusinessId(randomUUID());
  const locationId = asLocationId(randomUUID());
  const secondLocationId = asLocationId(randomUUID());
  const productA = randomUUID();
  const productB = randomUUID();
  const productC = randomUUID();
  const productD = randomUUID();
  const bundleX = randomUUID();
  const bundleY = randomUUID();
  let membershipId = "";
  let ownerMembershipId = "";
  let cashierMembershipId = "";
  let activeActorId = actorId;
  let activeMembershipId = "";
  let activeRole: "OWNER" | "MANAGER" | "CASHIER" = "MANAGER";

  function database(): DatabaseConnection {
    if (!admin) throw new Error("QA admin database is not initialized");
    return admin;
  }

  function context(): ExecutionContext {
    return {
      actorId: activeActorId,
      businessId,
      locationId,
      membershipId: asMembershipId(activeMembershipId || membershipId),
      role: activeRole,
    };
  }

  function services() {
    if (!runtime) throw new Error("QA runtime database is not initialized");
    const transactions = new DrizzleTransactionManager(runtime);
    const contexts = { getExecutionContext: () => Promise.resolve(context()) };
    const inventories = new DrizzleInventoryRepositoryFactory();
    const catalogs = new DrizzleCatalogRepositoryFactory();
    return {
      receive: new ReceiveStock(contexts, transactions, inventories, catalogs),
      adjust: new AdjustStock(contexts, transactions, inventories, catalogs),
      reserve: new ReserveStock(contexts, transactions, inventories, catalogs),
      reserveBundle: new ReserveBundleStock(contexts, transactions, inventories, catalogs),
      release: new ReleaseStock(contexts, transactions, inventories),
      consume: new ConsumeStock(contexts, transactions, inventories),
      inventoryQueries: new InventoryQueryService(contexts, transactions, inventories),
      catalogQueries: new CatalogQueryService(contexts, transactions, catalogs),
    };
  }

  async function asAuthenticatedCashier<T>(work: (client: TransactionSql) => Promise<T>): Promise<T> {
    return await database().sql.begin<Promise<T>>(async (client) => {
      await client.unsafe("set local role authenticated");
      await client.unsafe("select set_config('request.jwt.claim.sub', $1, true)", [cashierActorId]);
      return work(client);
    });
  }

  function receive(productId: string, key: string, quantity: bigint): ReceiveStockCommand {
    return { businessId, locationId, productId: asProductId(productId), quantity, idempotencyKey: key };
  }

  function adjust(productId: string, key: string, quantityDelta: bigint): AdjustStockCommand {
    return { businessId, locationId, productId: asProductId(productId), quantityDelta, idempotencyKey: key };
  }

  function reserve(productId: string, key: string, sourceReference: string, quantity: bigint): ReserveStockCommand {
    return {
      businessId,
      locationId,
      productId: asProductId(productId),
      quantity,
      sourceNamespace: "independent-qa",
      sourceReference,
      sourceLineReference: null,
      idempotencyKey: key,
    };
  }

  function reserveBundle(bundleId: string, key: string, sourceReference: string): ReserveBundleCommand {
    return {
      businessId,
      locationId,
      bundleId: asBundleId(bundleId),
      quantity: BigInt(1),
      sourceNamespace: "independent-qa",
      sourceReference,
      sourceLineReference: null,
      idempotencyKey: key,
    };
  }

  async function cleanOperationData(): Promise<void> {
    await database().sql`delete from public.stock_reservations where business_id = ${businessId}::uuid`;
    await database().sql`delete from public.outbox_events where business_id = ${businessId}::uuid`;
    await database().sql`delete from public.stock_movements where business_id = ${businessId}::uuid`;
    await database().sql`delete from public.idempotency_records where business_id = ${businessId}::uuid`;
    await database().sql`delete from public.inventory_positions where business_id = ${businessId}::uuid`;
  }

  beforeAll(async () => {
    admin = createDatabaseConnection(undefined, { max: 5 });
    try {
      await database().sql`
        insert into auth.users (
          id, aud, role, email, email_confirmed_at, created_at, updated_at,
          raw_app_meta_data, raw_user_meta_data
        ) values
          (${actorId}::uuid, 'authenticated', 'authenticated',
           ${`sprint-2-independent-qa-manager-${actorId}@example.test`}, now(), now(), now(), '{}'::jsonb, '{}'::jsonb),
          (${ownerActorId}::uuid, 'authenticated', 'authenticated',
           ${`sprint-2-independent-qa-owner-${ownerActorId}@example.test`}, now(), now(), now(), '{}'::jsonb, '{}'::jsonb),
          (${cashierActorId}::uuid, 'authenticated', 'authenticated',
           ${`sprint-2-independent-qa-cashier-${cashierActorId}@example.test`}, now(), now(), now(), '{}'::jsonb, '{}'::jsonb)
      `;
      await database().sql`
        insert into public.businesses (id, name, created_by)
        values (${businessId}::uuid, 'Sprint 2 Independent QA', ${ownerActorId}::uuid)
      `;
      await database().sql.begin(async (client) => {
        await client.unsafe("select set_config('request.jwt.claim.sub', $1, true)", [ownerActorId]);
        await client.unsafe(
          `insert into public.business_memberships (business_id, user_id, role, is_active)
           values
             ($1::uuid, $2::uuid, 'OWNER', true),
             ($1::uuid, $3::uuid, 'MANAGER', true),
             ($1::uuid, $4::uuid, 'CASHIER', true)`,
          [businessId, ownerActorId, actorId, cashierActorId],
        );
      });
      await database().sql`
        insert into public.locations (id, business_id, name, is_active)
        values
          (${locationId}::uuid, ${businessId}::uuid, 'QA Main', true),
          (${secondLocationId}::uuid, ${businessId}::uuid, 'QA Secondary', false)
      `;
      await database().sql.begin(async (client) => {
        await client.unsafe("select set_config('request.jwt.claim.sub', $1, true)", [actorId]);
        await client.unsafe(
          `insert into public.products (id, business_id, sku, sku_normalized, name, category, status)
           values
             ($1::uuid, $5::uuid, 'QA-A', 'qa-a', 'QA Product A', 'QA', 'ACTIVE'),
             ($2::uuid, $5::uuid, 'QA-B', 'qa-b', 'QA Product B', 'QA', 'ACTIVE'),
             ($3::uuid, $5::uuid, 'QA-C', 'qa-c', 'QA Product C', 'QA', 'ACTIVE'),
             ($4::uuid, $5::uuid, 'QA-D', 'qa-d', 'QA Product D', 'QA', 'ACTIVE')`,
          [productA, productB, productC, productD, businessId],
        );
        await client.unsafe(
          `insert into public.bundles (id, business_id, sku, sku_normalized, name, status)
           values
             ($1::uuid, $3::uuid, 'QA-X', 'qa-x', 'QA Bundle X', 'ACTIVE'),
             ($2::uuid, $3::uuid, 'QA-Y', 'qa-y', 'QA Bundle Y', 'ACTIVE')`,
          [bundleX, bundleY, businessId],
        );
        await client.unsafe(
          `insert into public.bundle_components (business_id, bundle_id, product_id, required_quantity)
           values
             ($1::uuid, $2::uuid, $4::uuid, 1), ($1::uuid, $2::uuid, $5::uuid, 1),
             ($1::uuid, $3::uuid, $5::uuid, 1), ($1::uuid, $3::uuid, $4::uuid, 1)`,
          [businessId, bundleX, bundleY, productA, productB],
        );
      });
      const memberships = await database().sql`
        select id, user_id::text from public.business_memberships
        where business_id = ${businessId}::uuid
      `;
      membershipId = String(memberships.find((row) => row.user_id === actorId)?.id ?? "");
      ownerMembershipId = String(memberships.find((row) => row.user_id === ownerActorId)?.id ?? "");
      cashierMembershipId = String(memberships.find((row) => row.user_id === cashierActorId)?.id ?? "");
      activeMembershipId = membershipId;

      runtimeRoleName = `sprint2_independent_qa_${randomUUID().replaceAll("-", "")}`;
      const password = randomUUID();
      await database().sql.unsafe(
        `create role ${runtimeRoleName} login nosuperuser nocreatedb nocreaterole noinherit noreplication nobypassrls password '${password}'`,
      );
      await database().sql.unsafe(`grant inventory_app to ${runtimeRoleName} with inherit false, set true`);
      runtime = await createVerifiedRuntimeDatabaseConnection(
        `postgresql://${runtimeRoleName}:${password}@127.0.0.1:54322/postgres`,
        { max: 8 },
      );
    } catch (error) {
      await runtime?.close();
      if (runtimeRoleName) await database().sql.unsafe(`drop role if exists ${runtimeRoleName}`);
      await database().sql`delete from public.businesses where id = ${businessId}::uuid`;
      await database().sql`delete from auth.users where id in (${actorId}::uuid, ${ownerActorId}::uuid, ${cashierActorId}::uuid)`;
      await database().close();
      admin = undefined;
      throw error;
    }
  });

  afterAll(async () => {
    await runtime?.close();
    runtime = undefined;
    if (!admin) return;
    await cleanOperationData();
    await database().sql`delete from public.businesses where id = ${businessId}::uuid`;
    await database().sql`delete from auth.users where id in (${actorId}::uuid, ${ownerActorId}::uuid, ${cashierActorId}::uuid)`;
    if (runtimeRoleName) await database().sql.unsafe(`drop role if exists ${runtimeRoleName}`);
    await database().close();
    admin = undefined;
  });

  it("keeps reserved <= onHand when AdjustLoss competes with Reserve", async () => {
    await cleanOperationData();
    const api = services();
    await api.receive.execute(receive(productC, "qa-adjust-reserve-seed", BigInt(10)));
    const outcomes = await Promise.allSettled([
      api.adjust.execute(adjust(productC, "qa-adjust-loss", BigInt(-6))),
      api.reserve.execute(reserve(productC, "qa-reserve-compete", "qa-adjust-reserve", BigInt(6))),
    ]);
    expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
    const rows = await database().sql`
      select on_hand_quantity, reserved_quantity, on_hand_quantity - reserved_quantity as available_quantity
      from public.inventory_positions
      where business_id = ${businessId}::uuid and product_id = ${productC}::uuid
    `;
    expect(rows).toHaveLength(1);
    expect(BigInt(String(rows[0]?.reserved_quantity))).toBeLessThanOrEqual(BigInt(String(rows[0]?.on_hand_quantity)));
    expect(BigInt(String(rows[0]?.available_quantity))).toBeGreaterThanOrEqual(BigInt(0));
  });

  it("permits Owner and Manager ReceiveStock but denies Cashier and unauthenticated actors before mutation", async () => {
    await cleanOperationData();
    const api = services();
    for (const [role, testActorId, testMembershipId] of [
      ["OWNER", ownerActorId, ownerMembershipId],
      ["MANAGER", actorId, membershipId],
    ] as const) {
      activeRole = role;
      activeActorId = testActorId;
      activeMembershipId = testMembershipId;
      await expect(api.receive.execute(receive(productA, `qa-role-${role.toLowerCase()}`, BigInt(1)))).resolves.toMatchObject({
        onHandQuantity: expectedPooledOnHand(role),
      });
    }
    activeRole = "CASHIER";
    activeActorId = cashierActorId;
    activeMembershipId = cashierMembershipId;
    await expect(api.receive.execute(receive(productA, "qa-role-cashier", BigInt(1)))).rejects.toMatchObject({ code: "NOT_AUTHORIZED" });
    const unauthenticated = new ReceiveStock(
      { getExecutionContext: () => Promise.resolve(null) },
      new DrizzleTransactionManager(runtime!),
      new DrizzleInventoryRepositoryFactory(),
      new DrizzleCatalogRepositoryFactory(),
    );
    await expect(unauthenticated.execute(receive(productA, "qa-role-unauthenticated", BigInt(1)))).rejects.toMatchObject({
      code: "UNAUTHENTICATED",
    });
    const rows = await database().sql`
      select on_hand_quantity from public.inventory_positions
      where business_id = ${businessId}::uuid and product_id = ${productA}::uuid
    `;
    expect(rows).toEqual([{ on_hand_quantity: "2" }]);
    activeRole = "MANAGER";
    activeActorId = actorId;
    activeMembershipId = membershipId;
  });

  it("blocks Cashier base-table reads while preserving the safe application projection", async () => {
    await cleanOperationData();
    const api = services();
    try {
      const directPrivileges = await database().sql`
        select table_name,
               has_table_privilege('authenticated', format('public.%s', table_name), 'SELECT') as can_select
        from (values
          ('products'), ('product_images'), ('catalog_price_history'),
          ('inventory_positions'), ('stock_movements'), ('stock_reservations')
        ) protected_tables(table_name)
        order by table_name
      `;
      expect(directPrivileges).toEqual([
        { table_name: "catalog_price_history", can_select: false },
        { table_name: "inventory_positions", can_select: false },
        { table_name: "product_images", can_select: false },
        { table_name: "products", can_select: false },
        { table_name: "stock_movements", can_select: false },
        { table_name: "stock_reservations", can_select: false },
      ]);
      const selectPolicyRoles = await database().sql`
        select relation.relname as table_name,
               array_agg(role_info.rolname order by role_info.rolname) as role_names
        from pg_policy policy
        join pg_class relation on relation.oid = policy.polrelid
        cross join unnest(policy.polroles) policy_role
        join pg_roles role_info on role_info.oid = policy_role
        where relation.relname in ('products', 'product_images', 'catalog_price_history',
                                   'inventory_positions', 'stock_movements', 'stock_reservations')
          and policy.polcmd = 'r'
        group by relation.relname
        order by relation.relname
      `;
      expect(selectPolicyRoles).toEqual([
        { table_name: "catalog_price_history", role_names: ["inventory_app"] },
        { table_name: "inventory_positions", role_names: ["inventory_app"] },
        { table_name: "product_images", role_names: ["inventory_app"] },
        { table_name: "products", role_names: ["inventory_app"] },
        { table_name: "stock_movements", role_names: ["inventory_app"] },
        { table_name: "stock_reservations", role_names: ["inventory_app"] },
      ]);

      activeRole = "MANAGER";
      activeActorId = actorId;
      activeMembershipId = membershipId;
      await api.receive.execute(receive(productA, "qa-exposure-seed", BigInt(5)));
      await api.reserve.execute(reserve(productA, "qa-exposure-reserve", "qa-exposure-sale", BigInt(2)));

      await expect(asAuthenticatedCashier((client) => client.unsafe(
        "select id from public.stock_movements where business_id = $1::uuid",
        [businessId],
      ))).rejects.toMatchObject({ code: "42501" });
      await expect(asAuthenticatedCashier((client) => client.unsafe(
        "select source_namespace, source_reference from public.stock_reservations where business_id = $1::uuid",
        [businessId],
      ))).rejects.toMatchObject({ code: "42501" });
      await expect(asAuthenticatedCashier((client) => client.unsafe(
        "select on_hand_quantity, reserved_quantity from public.inventory_positions where business_id = $1::uuid",
        [businessId],
      ))).rejects.toMatchObject({ code: "42501" });
      await expect(asAuthenticatedCashier((client) => client.unsafe(
        "select current_cost_minor, current_cost_currency from public.products where id = $1::uuid",
        [productA],
      ))).rejects.toMatchObject({ code: "42501" });
      await expect(asAuthenticatedCashier((client) => client.unsafe(
        "select price_kind, amount_minor, currency from public.catalog_price_history where product_id = $1::uuid",
        [productA],
      ))).rejects.toMatchObject({ code: "42501" });

      activeRole = "CASHIER";
      activeActorId = cashierActorId;
      activeMembershipId = cashierMembershipId;
      const snapshot = await api.inventoryQueries.snapshot(businessId, locationId);
      expect(snapshot.locationLabel).toBe("QA Main");
      expect(snapshot.movements).toEqual([]);
      expect(snapshot.reservations).toEqual([]);
      expect(snapshot.positions).toEqual(expect.arrayContaining([
        expect.objectContaining({
          productId: productA,
          onHandQuantity: BigInt(5),
          reservedQuantity: BigInt(2),
          availableQuantity: BigInt(3),
        }),
      ]));
      const products = await api.catalogQueries.listProducts(businessId);
      expect(products).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: productA, sku: "QA-A", name: "QA Product A" }),
      ]));
      const appProjection = createInventoryWorkspaceViewModel({
        context: context(),
        actorDisplayName: "QA Cashier",
        products,
        bundles: await api.catalogQueries.listBundles(businessId),
        snapshot,
      });
      const projectedProduct = appProjection.positions.find((row) => row.productId === productA);
      expect(projectedProduct).toMatchObject({ productId: productA, sku: "QA-A", onHand: "5", reserved: "2", available: "3" });
      expect(projectedProduct).not.toHaveProperty("currentCost");
      expect(JSON.stringify(appProjection)).not.toMatch(/cost|margin/iu);
      await expect(api.receive.execute(receive(productA, "qa-exposure-cashier-receive", BigInt(1))))
        .rejects.toMatchObject({ code: "NOT_AUTHORIZED" });
      await expect(api.adjust.execute(adjust(productA, "qa-exposure-cashier-adjust", BigInt(1))))
        .rejects.toMatchObject({ code: "NOT_AUTHORIZED" });

      activeRole = "MANAGER";
      activeActorId = actorId;
      activeMembershipId = membershipId;
      const managerSnapshot = await api.inventoryQueries.snapshot(businessId, locationId);
      expect(managerSnapshot.movements.length).toBeGreaterThan(0);
      expect(managerSnapshot.reservations.length).toBeGreaterThan(0);
      const managerProducts = await api.catalogQueries.listProducts(businessId);
      expect(managerProducts).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: productA, sku: "QA-A" }),
      ]));
      await expect(api.catalogQueries.priceHistory(businessId, { kind: "PRODUCT", id: asProductId(productA) }))
        .resolves.toEqual(expect.any(Array));
    } finally {
      activeRole = "MANAGER";
      activeActorId = actorId;
      activeMembershipId = membershipId;
      await cleanOperationData();
    }
  });

  it("keeps reservation lifecycle server-side under PROCESS_SALES without granting inventory adjustment", async () => {
    await cleanOperationData();
    const api = services();
    try {
      activeRole = "MANAGER";
      activeActorId = actorId;
      activeMembershipId = membershipId;
      await api.receive.execute(receive(productC, "qa-cashier-reservation-seed", BigInt(10)));

      activeRole = "CASHIER";
      activeActorId = cashierActorId;
      activeMembershipId = cashierMembershipId;
      await expect(api.receive.execute(receive(productC, "qa-cashier-receive-denied", BigInt(1)))).rejects.toMatchObject({ code: "NOT_AUTHORIZED" });
      await expect(api.adjust.execute(adjust(productC, "qa-cashier-adjust-denied", BigInt(1)))).rejects.toMatchObject({ code: "NOT_AUTHORIZED" });

      const consumable = await api.reserve.execute(reserve(productC, "qa-cashier-reserve-consume", "qa-cashier-sale", BigInt(4)));
      const consumed = await api.consume.execute({
        businessId,
        locationId,
        reservationId: consumable.reservationId,
        idempotencyKey: "qa-cashier-consume",
      });
      expect(consumed.status).toBe("CONSUMED");

      const releasable = await api.reserve.execute(reserve(productC, "qa-cashier-reserve-release", "qa-cashier-hold", BigInt(2)));
      const released = await api.release.execute({
        businessId,
        locationId,
        reservationId: releasable.reservationId,
        idempotencyKey: "qa-cashier-release",
      });
      expect(released.status).toBe("RELEASED");
    } finally {
      activeRole = "MANAGER";
      activeActorId = actorId;
      activeMembershipId = membershipId;
    }
  });

  it("allows exactly one terminal transition when Release competes with Consume", async () => {
    await cleanOperationData();
    const api = services();
    await api.receive.execute(receive(productC, "qa-terminal-seed", BigInt(10)));
    const reservation = await api.reserve.execute(reserve(productC, "qa-terminal-reserve", "qa-terminal", BigInt(6)));
    const releaseCommand: ReleaseStockCommand = {
      businessId, locationId, reservationId: reservation.reservationId, idempotencyKey: "qa-release-race",
    };
    const consumeCommand: ConsumeStockCommand = {
      businessId, locationId, reservationId: reservation.reservationId, idempotencyKey: "qa-consume-race",
    };
    const outcomes = await Promise.allSettled([
      api.release.execute(releaseCommand),
      api.consume.execute(consumeCommand),
    ]);
    expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
    const reservationRows = await database().sql`
      select status::text from public.stock_reservations where id = ${reservation.reservationId}::uuid
    `;
    expect(["RELEASED", "CONSUMED"]).toContain(reservationRows[0]?.status);
  });

  it("creates one InventoryPosition during concurrent first mutation", async () => {
    await cleanOperationData();
    const api = services();
    await Promise.all([
      api.receive.execute(receive(productD, "qa-first-a", BigInt(2))),
      api.receive.execute(receive(productD, "qa-first-b", BigInt(3))),
    ]);
    const rows = await database().sql`
      select count(*)::int as position_count, sum(on_hand_quantity)::bigint as on_hand
      from public.inventory_positions
      where business_id = ${businessId}::uuid and product_id = ${productD}::uuid and location_id = ${locationId}::uuid
    `;
    expect(rows).toEqual([{ position_count: 1, on_hand: "5" }]);
  });

  it("rolls back every Bundle component when any component cannot reserve", async () => {
    await cleanOperationData();
    const api = services();
    await api.receive.execute(receive(productA, "qa-bundle-partial-seed", BigInt(5)));
    await expect(api.reserveBundle.execute(reserveBundle(bundleX, "qa-bundle-partial", "qa-bundle-partial"))).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
    });
    const rows = await database().sql`
      select
        (select count(*)::int from public.stock_reservations where business_id = ${businessId}::uuid) as reservations,
        coalesce((select sum(reserved_quantity)::bigint from public.inventory_positions where business_id = ${businessId}::uuid), 0)::bigint as reserved
    `;
    expect(rows).toEqual([{ reservations: 0, reserved: "0" }]);
  });

  it("reserves overlapping reverse-declared Bundles without an avoidable deadlock", async () => {
    await cleanOperationData();
    const api = services();
    await api.receive.execute(receive(productA, "qa-bundle-deadlock-a", BigInt(5)));
    await api.receive.execute(receive(productB, "qa-bundle-deadlock-b", BigInt(5)));
    const timeout = new Promise<never>((_resolve, reject) => { setTimeout(() => { reject(new Error("bundle deadlock timeout")); }, 5_000); });
    await Promise.race([
      Promise.all([
        api.reserveBundle.execute(reserveBundle(bundleX, "qa-bundle-x", "qa-bundle-x")),
        api.reserveBundle.execute(reserveBundle(bundleY, "qa-bundle-y", "qa-bundle-y")),
      ]),
      timeout,
    ]);
    const rows = await database().sql`
      select product_id::text, reserved_quantity
      from public.inventory_positions
      where business_id = ${businessId}::uuid and product_id in (${productA}::uuid, ${productB}::uuid)
      order by product_id
    `;
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.reserved_quantity === "2")).toBe(true);
  });

  it("rejects a StockMovement whose Product or Location disagrees with its InventoryPosition", async () => {
    await cleanOperationData();
    const api = services();
    const received = await api.receive.execute(receive(productA, "qa-linkage-seed", BigInt(5)));
    let inconsistentInsertSucceeded = false;
    await expect(runtime!.sql.begin(async (client) => {
      await client.unsafe("set local role inventory_app");
      await client.unsafe("select set_config('request.jwt.claim.sub', $1, true)", [actorId]);
      await client.unsafe(
        `insert into public.stock_movements (
           business_id, inventory_position_id, product_id, location_id,
           movement_type, quantity_delta, on_hand_before, on_hand_after,
           reserved_after, available_after, actor_id, operation_namespace, idempotency_key
         ) values ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'ADJUSTMENT_GAIN', 1, 5, 6, 0, 6, $5::uuid, 'inventory.qa-forged', 'qa-forged-linkage')`,
        [businessId, received.inventoryPositionId, productB, secondLocationId, actorId],
      );
      inconsistentInsertSucceeded = true;
      throw new RollbackProbe();
    })).rejects.toMatchObject({
      code: "23503",
      constraint_name: "stock_movements_exact_position_identity_fk",
    });
    expect(inconsistentInsertSucceeded).toBe(false);
  });

  it("rejects a StockReservation whose Product or Location disagrees with its InventoryPosition", async () => {
    await cleanOperationData();
    const api = services();
    const received = await api.receive.execute(receive(productA, "qa-reservation-linkage-seed", BigInt(5)));
    let inconsistentInsertSucceeded = false;
    await expect(runtime!.sql.begin(async (client) => {
      await client.unsafe("set local role inventory_app");
      await client.unsafe("select set_config('request.jwt.claim.sub', $1, true)", [actorId]);
      await client.unsafe(
        `insert into public.stock_reservations (
           business_id, inventory_position_id, product_id, location_id, quantity,
           source_namespace, source_reference, source_line_reference, actor_id
         ) values ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 1,
           'independent-qa', 'qa-forged-reservation-linkage', null, $5::uuid)`,
        [businessId, received.inventoryPositionId, productB, secondLocationId, actorId],
      );
      inconsistentInsertSucceeded = true;
      throw new RollbackProbe();
    })).rejects.toMatchObject({
      code: "23503",
      constraint_name: "stock_reservations_exact_position_identity_fk",
    });
    expect(inconsistentInsertSucceeded).toBe(false);
  });

  it("denies UPDATE and DELETE of committed StockMovement rows to inventory_app", async () => {
    await cleanOperationData();
    const api = services();
    const received = await api.receive.execute(receive(productA, "qa-immutable-seed", BigInt(5)));
    const mutate = (statement: string) => runtime!.sql.begin(async (client) => {
      await client.unsafe("set local role inventory_app");
      await client.unsafe("select set_config('request.jwt.claim.sub', $1, true)", [actorId]);
      await client.unsafe(statement, [received.stockMovementId]);
    });
    await expect(mutate("update public.stock_movements set quantity_delta = 999 where id = $1::uuid")).rejects.toMatchObject({ code: "42501" });
    await expect(mutate("delete from public.stock_movements where id = $1::uuid")).rejects.toMatchObject({ code: "42501" });
  });
});
