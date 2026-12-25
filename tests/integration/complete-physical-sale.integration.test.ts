import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  CompletePhysicalSale,
  DrizzleSalesRepositoryFactory,
  type CompletePhysicalSaleCommand,
} from "../../src/modules/sales";
import {
  DrizzleCatalogRepositoryFactory,
  TransactionBoundCatalogCommerceReaderFactory,
  asBundleId,
  asProductId,
  type ProductId,
} from "../../src/modules/catalog";
import {
  DrizzleInventoryRepositoryFactory,
  ReceiveStock,
  TransactionBoundInventoryCommerceWriterFactory,
} from "../../src/modules/inventory";
import type { ExecutionContext } from "../../src/shared/primitives/execution-context";
import { asActorId, asBusinessId, asLocationId, asMembershipId } from "../../src/shared/primitives/identifiers";
import { Money } from "../../src/shared/primitives/money";
import { createDatabaseConnection, createVerifiedRuntimeDatabaseConnection, type DatabaseConnection } from "../../src/shared/infrastructure/database/client";
import { DrizzleTransactionManager } from "../../src/shared/infrastructure/database/transaction-manager";

const php = (minor: number | string) => Money.fromMinorUnits(BigInt(minor), "PHP");

describe("CompletePhysicalSale PostgreSQL integration", () => {
  let admin: DatabaseConnection | undefined;
  let runtime: DatabaseConnection | undefined;
  let runtimeRoleName = "";
  let ownerMembershipId = "";
  let managerMembershipId = "";
  let cashierMembershipId = "";

  const ownerActor = asActorId(randomUUID());
  const managerActor = asActorId(randomUUID());
  const cashierActor = asActorId(randomUUID());
  const businessId = asBusinessId(randomUUID());
  const locationId = asLocationId(randomUUID());
  const productA = asProductId(randomUUID());
  const productB = asProductId(randomUUID());
  const bundleId = asBundleId(productB);
  const tenantBId = randomUUID();
  const tenantBLocationId = randomUUID();
  const tenantBProductId = asProductId(randomUUID());
  const tenantBBundleId = asBundleId(randomUUID());

  function database(): DatabaseConnection {
    if (!admin) throw new Error("Admin database is not initialized");
    return admin;
  }

  function runtimeDatabase(): DatabaseConnection {
    if (!runtime) throw new Error("Runtime database is not initialized");
    return runtime;
  }

  function context(role: "MANAGER" | "CASHIER" | "OWNER" = "MANAGER"): ExecutionContext {
    return {
      actorId: role === "CASHIER" ? cashierActor : role === "OWNER" ? ownerActor : managerActor,
      businessId,
      locationId,
      membershipId: asMembershipId(role === "CASHIER" ? cashierMembershipId : role === "OWNER" ? ownerMembershipId : managerMembershipId),
      role,
    };
  }

  function completePhysicalSale(role: "MANAGER" | "CASHIER" | "OWNER" = "CASHIER"): CompletePhysicalSale {
    const transactions = new DrizzleTransactionManager(runtimeDatabase());
    return new CompletePhysicalSale(
      { getExecutionContext: () => Promise.resolve(context(role)) },
      transactions,
      new DrizzleSalesRepositoryFactory(),
      new TransactionBoundCatalogCommerceReaderFactory(new DrizzleCatalogRepositoryFactory()),
      new TransactionBoundInventoryCommerceWriterFactory(new DrizzleInventoryRepositoryFactory()),
    );
  }

  function saleCommand(overrides: Partial<CompletePhysicalSaleCommand> = {}): CompletePhysicalSaleCommand {
    return {
      idempotencyKey: randomUUID(),
      lines: [{
        targetType: "PRODUCT",
        targetId: productA,
        quantity: BigInt(2),
        selectedPriceTier: "RETAIL",
        expectedBaseUnitPrice: php(1000),
        manualDiscountPerUnit: php(0),
      }],
      payments: [{ method: "CASH", amount: php(2000), externalReference: null }],
      ...overrides,
    };
  }

  async function receive(productId: ProductId, quantity: number): Promise<void> {
    const service = new ReceiveStock(
      { getExecutionContext: () => Promise.resolve(context("MANAGER")) },
      new DrizzleTransactionManager(runtimeDatabase()),
      new DrizzleInventoryRepositoryFactory(),
      new DrizzleCatalogRepositoryFactory(),
    );
    await service.execute({
      businessId,
      locationId,
      productId,
      quantity: BigInt(quantity),
      idempotencyKey: `seed-${productId}-${randomUUID()}`,
    });
  }

  async function resetTenant(): Promise<void> {
    await database().sql`delete from public.stock_reservations where business_id = ${businessId}::uuid`;
    await database().sql`delete from public.outbox_events where business_id = ${businessId}::uuid`;
    await database().sql`delete from public.stock_movements where business_id = ${businessId}::uuid`;
    await database().sql`delete from public.idempotency_records where business_id = ${businessId}::uuid`;
    await database().sql`delete from public.inventory_positions where business_id = ${businessId}::uuid`;
    await database().sql`delete from public.businesses where id = ${businessId}::uuid`;

    await database().sql.begin(async (client) => {
      await client.unsafe("select set_config('request.jwt.claim.sub', $1, true)", [ownerActor]);
      await client.unsafe(
        `insert into public.businesses (id, name, created_by)
         values ($1::uuid, 'Complete Physical Sale Test', $2::uuid)`,
        [businessId, ownerActor],
      );
      await client.unsafe(
        `insert into public.business_memberships (business_id, user_id, role, is_active)
         values
           ($1::uuid, $2::uuid, 'OWNER', true),
           ($1::uuid, $3::uuid, 'MANAGER', true),
           ($1::uuid, $4::uuid, 'CASHIER', true)`,
        [businessId, ownerActor, managerActor, cashierActor],
      );
    });
    await database().sql`
      insert into public.locations (id, business_id, name, is_active)
      values (${locationId}::uuid, ${businessId}::uuid, 'Main Counter', true)
    `;
    await database().sql.begin(async (client) => {
      await client.unsafe("select set_config('request.jwt.claim.sub', $1, true)", [managerActor]);
      await client.unsafe(
        `insert into public.products (
           id, business_id, sku, sku_normalized, name, category, status,
           current_cost_minor, current_cost_currency,
           current_retail_price_minor, current_retail_price_currency,
           current_technician_price_minor, current_technician_price_currency
         ) values
           ($1::uuid, $2::uuid, 'SALE-A', 'sale-a', 'Sale Product A', 'Test', 'ACTIVE', 600, 'PHP', 1000, 'PHP', 800, 'PHP'),
           ($3::uuid, $2::uuid, 'SALE-B', 'sale-b', 'Sale Product B', 'Test', 'ACTIVE', 300, 'PHP', 500, 'PHP', 400, 'PHP')`,
        [productA, businessId, productB],
      );
      await client.unsafe(
        `insert into public.bundles (
           id, business_id, sku, sku_normalized, name, status,
           current_retail_price_minor, current_retail_price_currency,
           current_technician_price_minor, current_technician_price_currency
         ) values ($1::uuid, $2::uuid, 'BUNDLE-AB', 'bundle-ab', 'Bundle AB', 'ACTIVE', 1800, 'PHP', 1500, 'PHP')`,
        [bundleId, businessId],
      );
      await client.unsafe(
        `insert into public.bundle_components (business_id, bundle_id, product_id, required_quantity)
         values ($1::uuid, $2::uuid, $3::uuid, 1), ($1::uuid, $2::uuid, $4::uuid, 2)`,
        [businessId, bundleId, productA, productB],
      );
    });
    const memberships = await database().sql`
      select user_id::text, id::text from public.business_memberships
      where business_id = ${businessId}::uuid
    `;
    ownerMembershipId = String(memberships.find((row) => row.user_id === ownerActor)?.id ?? "");
    managerMembershipId = String(memberships.find((row) => row.user_id === managerActor)?.id ?? "");
    cashierMembershipId = String(memberships.find((row) => row.user_id === cashierActor)?.id ?? "");
  }

  beforeAll(async () => {
    admin = createDatabaseConnection(undefined, { max: 6 });
    await database().sql`
      insert into auth.users (
        id, aud, role, email, email_confirmed_at, created_at, updated_at,
        raw_app_meta_data, raw_user_meta_data
      ) values
        (${ownerActor}::uuid, 'authenticated', 'authenticated', ${`sale-owner-${ownerActor}@example.test`}, now(), now(), now(), '{}'::jsonb, '{}'::jsonb),
        (${managerActor}::uuid, 'authenticated', 'authenticated', ${`sale-manager-${managerActor}@example.test`}, now(), now(), now(), '{}'::jsonb, '{}'::jsonb),
        (${cashierActor}::uuid, 'authenticated', 'authenticated', ${`sale-cashier-${cashierActor}@example.test`}, now(), now(), now(), '{}'::jsonb, '{}'::jsonb)
    `;
    runtimeRoleName = `sale_runtime_${randomUUID().replaceAll("-", "")}`;
    const password = randomUUID();
    await database().sql.unsafe(
      `create role ${runtimeRoleName} login nosuperuser nocreatedb nocreaterole noinherit noreplication nobypassrls password '${password}'`,
    );
    await database().sql.unsafe(`grant inventory_app to ${runtimeRoleName} with inherit false, set true`);
    runtime = await createVerifiedRuntimeDatabaseConnection(
      `postgresql://${runtimeRoleName}:${password}@127.0.0.1:54322/postgres`,
      { max: 12 },
    );
    await resetTenant();
  });

  afterAll(async () => {
    await runtime?.close();
    runtime = undefined;
    if (!admin) return;
    await database().sql`delete from public.stock_reservations where business_id = ${businessId}::uuid`;
    await database().sql`delete from public.outbox_events where business_id = ${businessId}::uuid`;
    await database().sql`delete from public.stock_movements where business_id = ${businessId}::uuid`;
    await database().sql`delete from public.idempotency_records where business_id = ${businessId}::uuid`;
    await database().sql`delete from public.inventory_positions where business_id = ${businessId}::uuid`;
    await database().sql`delete from public.businesses where id = ${businessId}::uuid`;
    if (runtimeRoleName) await database().sql.unsafe(`drop role if exists ${runtimeRoleName}`);
    await database().sql`delete from auth.users where id in (${ownerActor}::uuid, ${managerActor}::uuid, ${cashierActor}::uuid)`;
    await database().close();
    admin = undefined;
  });

  it("completes a Cashier Retail sale atomically and redacts cost", async () => {
    await resetTenant();
    await receive(productA, 5);
    const command = saleCommand({ idempotencyKey: "happy-product" });
    const result = await completePhysicalSale("CASHIER").execute(command);

    expect(result.paymentStatus).toBe("PAID");
    expect(result.totalAmount).toEqual(php(2000));
    expect(result.outstandingAmount).toEqual(php(0));
    expect(result.items[0]).not.toHaveProperty("unitCostSnapshot");
    const rows = await database().sql`
      select total_amount_minor, total_amount_currency, channel::text, payment_terms::text, fulfillment_status::text, fulfilled_at is not null as fulfilled
      from public.orders where business_id = ${businessId}::uuid
    `;
    expect(rows).toEqual([{ total_amount_minor: "2000", total_amount_currency: "PHP", channel: "PHYSICAL_STORE", payment_terms: "PAY_NOW", fulfillment_status: "FULFILLED", fulfilled: true }]);
    const item = await database().sql`
      select selected_price_tier::text, base_unit_price_minor, manual_discount_per_unit_minor, final_unit_price_minor, line_total_minor, unit_cost_snapshot_minor
      from public.order_items where business_id = ${businessId}::uuid
    `;
    expect(item).toEqual([{ selected_price_tier: "RETAIL", base_unit_price_minor: "1000", manual_discount_per_unit_minor: "0", final_unit_price_minor: "1000", line_total_minor: "2000", unit_cost_snapshot_minor: "600" }]);
    const stock = await database().sql`
      select on_hand_quantity, reserved_quantity, on_hand_quantity - reserved_quantity as available
      from public.inventory_positions where business_id = ${businessId}::uuid and product_id = ${productA}::uuid
    `;
    expect(stock).toEqual([{ on_hand_quantity: "3", reserved_quantity: "0", available: "3" }]);
    const movement = await database().sql`
      select movement_type::text, quantity_delta from public.stock_movements
      where business_id = ${businessId}::uuid and product_id = ${productA}::uuid and movement_type::text = 'SALE_FULFILLMENT'
    `;
    expect(movement).toEqual([{ movement_type: "SALE_FULFILLMENT", quantity_delta: "-2" }]);
  });

  it("supports Technician pricing and exact split applied Payments", async () => {
    await resetTenant();
    await receive(productA, 3);
    const result = await completePhysicalSale("CASHIER").execute(saleCommand({
      idempotencyKey: "technician-split",
      lines: [{
        targetType: "PRODUCT", targetId: productA, quantity: BigInt(2), selectedPriceTier: "TECHNICIAN", expectedBaseUnitPrice: php(800), manualDiscountPerUnit: php(0),
      }],
      payments: [
        { method: "GCASH", amount: php(1000), externalReference: "gcash-ref" },
        { method: "CASH", amount: php(600), externalReference: null },
      ],
    }));
    expect(result.totalAmount).toEqual(php(1600));
    expect(result.paidAmount).toEqual(php(1600));
    expect(result.items[0]?.selectedPriceTier).toBe("TECHNICIAN");
    const payments = await database().sql`
      select method::text, amount_minor, external_reference from public.payments where business_id = ${businessId}::uuid order by method
    `;
    expect(payments).toEqual([
      { method: "CASH", amount_minor: "600", external_reference: null },
      { method: "GCASH", amount_minor: "1000", external_reference: "gcash-ref" },
    ]);
  });

  it("expands a Bundle into Product fulfillment while preserving one Bundle OrderItem and deterministic COGS", async () => {
    await resetTenant();
    await Promise.all([receive(productA, 4), receive(productB, 8)]);
    const result = await completePhysicalSale("CASHIER").execute(saleCommand({
      idempotencyKey: "bundle-sale",
      lines: [{ targetType: "BUNDLE", targetId: bundleId, quantity: BigInt(2), selectedPriceTier: "RETAIL", expectedBaseUnitPrice: php(1800), manualDiscountPerUnit: php(0) }],
      payments: [{ method: "CARD", amount: php(3600), externalReference: "terminal-ref" }],
    }));
    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({ targetType: "BUNDLE", selectedPriceTier: "RETAIL", lineTotal: php(3600) });
    const item = await database().sql`
      select target_type::text, unit_cost_snapshot_minor from public.order_items where business_id = ${businessId}::uuid
    `;
    expect(item).toEqual([{ target_type: "BUNDLE", unit_cost_snapshot_minor: "1200" }]);
    const stock = await database().sql`
      select product_id, on_hand_quantity from public.inventory_positions where business_id = ${businessId}::uuid order by product_id
    `;
    expect(stock).toEqual([
      { product_id: productA, on_hand_quantity: "2" },
      { product_id: productB, on_hand_quantity: "4" },
    ].toSorted((left, right) => left.product_id.localeCompare(right.product_id)));
  });

  it("resolves same-UUID Product and Bundle targets independently", async () => {
    await resetTenant();
    await Promise.all([receive(productA, 2), receive(productB, 3)]);
    const result = await completePhysicalSale("CASHIER").execute(saleCommand({
      idempotencyKey: "same-uuid-product-bundle",
      lines: [
        { targetType: "PRODUCT", targetId: productB, quantity: BigInt(1), selectedPriceTier: "RETAIL", expectedBaseUnitPrice: php(500), manualDiscountPerUnit: php(0) },
        { targetType: "BUNDLE", targetId: bundleId, quantity: BigInt(1), selectedPriceTier: "RETAIL", expectedBaseUnitPrice: php(1800), manualDiscountPerUnit: php(0) },
      ],
      payments: [{ method: "CARD", amount: php(2300), externalReference: "same-uuid-ref" }],
    }));

    expect(result.items.map((item) => item.targetType)).toEqual(["PRODUCT", "BUNDLE"]);
    const items = await database().sql`
      select target_type::text, target_id, unit_cost_snapshot_minor
      from public.order_items where business_id = ${businessId}::uuid order by target_type
    `;
    expect(items).toEqual([
      { target_type: "BUNDLE", target_id: bundleId, unit_cost_snapshot_minor: "1200" },
      { target_type: "PRODUCT", target_id: productB, unit_cost_snapshot_minor: "300" },
    ]);
    const stock = await database().sql`
      select product_id, on_hand_quantity
      from public.inventory_positions where business_id = ${businessId}::uuid order by product_id
    `;
    expect(stock).toEqual([
      { product_id: productA, on_hand_quantity: "1" },
      { product_id: productB, on_hand_quantity: "0" },
    ].toSorted((left, right) => left.product_id.localeCompare(right.product_id)));
  });

  it("rolls back underpayment, overpayment, stale price, and insufficient Available", async () => {
    await resetTenant();
    await receive(productA, 1);
    await expect(completePhysicalSale("CASHIER").execute(saleCommand({ idempotencyKey: "underpay", payments: [{ method: "CASH", amount: php(1000), externalReference: null }] })))
      .rejects.toMatchObject({ code: "INSUFFICIENT_PAYMENT" });
    await expect(completePhysicalSale("CASHIER").execute(saleCommand({ idempotencyKey: "overpay", payments: [{ method: "CASH", amount: php(2001), externalReference: null }] })))
      .rejects.toMatchObject({ code: "OVERPAYMENT_NOT_SUPPORTED" });
    await expect(completePhysicalSale("CASHIER").execute(saleCommand({ idempotencyKey: "stale", lines: [{ ...saleCommand().lines[0]!, expectedBaseUnitPrice: php(999) }] })))
      .rejects.toMatchObject({ code: "PRICE_CHANGED" });
    await expect(completePhysicalSale("CASHIER").execute(saleCommand({ idempotencyKey: "insufficient", lines: [{ ...saleCommand().lines[0]!, quantity: BigInt(2) }] })))
      .rejects.toMatchObject({ code: "INSUFFICIENT_AVAILABLE" });
    const counts = await database().sql`
      select
        (select count(*) from public.orders where business_id = ${businessId}::uuid)::int as orders,
        (select count(*) from public.order_items where business_id = ${businessId}::uuid)::int as items,
        (select count(*) from public.payments where business_id = ${businessId}::uuid)::int as payments,
        (select count(*) from public.outbox_events where business_id = ${businessId}::uuid and event_type = 'sales.physical_sale_completed.v1')::int as outbox,
        (select count(*) from public.stock_movements where business_id = ${businessId}::uuid and movement_type::text = 'SALE_FULFILLMENT')::int as movements
    `;
    expect(counts).toEqual([{ orders: 0, items: 0, payments: 0, outbox: 0, movements: 0 }]);
  });

  it("denies Cashier discounts with no partial effects and allows Manager discounts", async () => {
    await resetTenant();
    await receive(productA, 2);
    await expect(completePhysicalSale("CASHIER").execute(saleCommand({
      idempotencyKey: "cashier-discount",
      lines: [{ ...saleCommand().lines[0]!, manualDiscountPerUnit: php(100) }],
      payments: [{ method: "CASH", amount: php(1800), externalReference: null }],
    }))).rejects.toMatchObject({ code: "MANUAL_DISCOUNT_NOT_AUTHORIZED" });
    const result = await completePhysicalSale("MANAGER").execute(saleCommand({
      idempotencyKey: "manager-discount",
      lines: [{ ...saleCommand().lines[0]!, manualDiscountPerUnit: php(100) }],
      payments: [{ method: "CASH", amount: php(1800), externalReference: null }],
    }));
    expect(result.totalAmount).toEqual(php(1800));
    expect(await database().sql`select count(*)::int as count from public.orders where business_id = ${businessId}::uuid`).toEqual([{ count: 1 }]);
  });

  it("replays idempotently, rejects semantic conflict, and prevents last-unit oversell", async () => {
    await resetTenant();
    await receive(productA, 3);
    const command = saleCommand({ idempotencyKey: "replay" });
    const first = await completePhysicalSale("CASHIER").execute(command);
    const replay = await completePhysicalSale("CASHIER").execute(command);
    expect(replay).toEqual(first);
    await expect(completePhysicalSale("CASHIER").execute({ ...command, lines: [{ ...command.lines[0]!, quantity: BigInt(1) }] }))
      .rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });

    await resetTenant();
    await receive(productA, 1);
    const outcomes = await Promise.allSettled([
      completePhysicalSale("CASHIER").execute(saleCommand({ idempotencyKey: "race-a", lines: [{ ...saleCommand().lines[0]!, quantity: BigInt(1) }], payments: [{ method: "CASH", amount: php(1000), externalReference: null }] })),
      completePhysicalSale("CASHIER").execute(saleCommand({ idempotencyKey: "race-b", lines: [{ ...saleCommand().lines[0]!, quantity: BigInt(1) }], payments: [{ method: "CASH", amount: php(1000), externalReference: null }] })),
    ]);
    expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.find((outcome) => outcome.status === "rejected")?.reason).toMatchObject({ code: "INSUFFICIENT_AVAILABLE" });
    expect(await database().sql`select count(*)::int as count from public.orders where business_id = ${businessId}::uuid`).toEqual([{ count: 1 }]);
  });

  it("collapses identical concurrent CompletePhysicalSale calls to one committed result", async () => {
    await resetTenant();
    await receive(productA, 2);
    const command = saleCommand({ idempotencyKey: "identical-concurrent-sale" });
    const [first, second] = await Promise.all([
      completePhysicalSale("CASHIER").execute(command),
      completePhysicalSale("CASHIER").execute(command),
    ]);

    expect(second).toEqual(first);
    const counts = await database().sql`
      select
        (select count(*) from public.orders where business_id = ${businessId}::uuid)::int as orders,
        (select count(*) from public.order_items where business_id = ${businessId}::uuid)::int as items,
        (select count(*) from public.payments where business_id = ${businessId}::uuid)::int as payments,
        (select count(*) from public.stock_movements where business_id = ${businessId}::uuid and product_id = ${productA}::uuid and movement_type::text = 'SALE_FULFILLMENT')::int as movements,
        (select count(*) from public.outbox_events where business_id = ${businessId}::uuid and event_type = 'sales.physical_sale_completed.v1')::int as outbox,
        (select count(*) from public.idempotency_records where business_id = ${businessId}::uuid and idempotency_key = 'identical-concurrent-sale')::int as idempotency
    `;
    expect(counts).toEqual([{ orders: 1, items: 1, payments: 1, movements: 1, outbox: 1, idempotency: 1 }]);
    expect(await database().sql`select on_hand_quantity from public.inventory_positions where business_id = ${businessId}::uuid and product_id = ${productA}::uuid`).toEqual([{ on_hand_quantity: "0" }]);
  });

  it("keeps reverse-order multi-Product full-sale concurrency deadlock-safe", async () => {
    await resetTenant();
    await Promise.all([receive(productA, 1), receive(productB, 1)]);
    const lineA = { targetType: "PRODUCT" as const, targetId: productA, quantity: BigInt(1), selectedPriceTier: "RETAIL" as const, expectedBaseUnitPrice: php(1000), manualDiscountPerUnit: php(0) };
    const lineB = { targetType: "PRODUCT" as const, targetId: productB, quantity: BigInt(1), selectedPriceTier: "RETAIL" as const, expectedBaseUnitPrice: php(500), manualDiscountPerUnit: php(0) };
    const outcomes = await Promise.allSettled([
      completePhysicalSale("CASHIER").execute(saleCommand({ idempotencyKey: "reverse-order-a", lines: [lineA, lineB], payments: [{ method: "CASH", amount: php(1500), externalReference: null }] })),
      completePhysicalSale("CASHIER").execute(saleCommand({ idempotencyKey: "reverse-order-b", lines: [lineB, lineA], payments: [{ method: "CASH", amount: php(1500), externalReference: null }] })),
    ]);
    expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.find((outcome) => outcome.status === "rejected")?.reason).toMatchObject({ code: "INSUFFICIENT_AVAILABLE" });
    expect(await database().sql`select count(*)::int as count from public.orders where business_id = ${businessId}::uuid`).toEqual([{ count: 1 }]);
  });

  it("does not allow a trusted Business A context to sell Business B targets or stock", async () => {
    await resetTenant();
    await database().sql`
      insert into public.businesses (id, name, created_by)
      values (${tenantBId}::uuid, 'Tenant Isolation Test', ${managerActor}::uuid)
    `;
    await database().sql`
      insert into public.business_memberships (business_id, user_id, role, is_active)
      values (${tenantBId}::uuid, ${managerActor}::uuid, 'MANAGER', true)
    `;
    await database().sql`
      insert into public.locations (id, business_id, name, is_active)
      values (${tenantBLocationId}::uuid, ${tenantBId}::uuid, 'Tenant B Counter', true)
    `;
    await database().sql.begin(async (client) => {
      await client.unsafe("select set_config('request.jwt.claim.sub', $1, true)", [managerActor]);
      await client.unsafe(
        `insert into public.products (
           id, business_id, sku, sku_normalized, name, category, status,
           current_cost_minor, current_cost_currency,
           current_retail_price_minor, current_retail_price_currency,
           current_technician_price_minor, current_technician_price_currency
         ) values (
           $1::uuid, $2::uuid, 'TENANT-B-PRODUCT', 'tenant-b-product', 'Tenant B Product', 'Test', 'ACTIVE',
           400, 'PHP', 700, 'PHP', 600, 'PHP'
         )`,
        [tenantBProductId, tenantBId],
      );
      await client.unsafe(
        `insert into public.bundles (
           id, business_id, sku, sku_normalized, name, status,
           current_retail_price_minor, current_retail_price_currency,
           current_technician_price_minor, current_technician_price_currency
         ) values ($1::uuid, $2::uuid, 'TENANT-B-BUNDLE', 'tenant-b-bundle', 'Tenant B Bundle', 'ACTIVE', 1200, 'PHP', 1000, 'PHP')`,
        [tenantBBundleId, tenantBId],
      );
      await client.unsafe(
        `insert into public.bundle_components (business_id, bundle_id, product_id, required_quantity)
         values ($1::uuid, $2::uuid, $3::uuid, 1)`,
        [tenantBId, tenantBBundleId, tenantBProductId],
      );
    });
    await database().sql`
      insert into public.inventory_positions (business_id, product_id, location_id, on_hand_quantity, reserved_quantity)
      values (${tenantBId}::uuid, ${tenantBProductId}::uuid, ${tenantBLocationId}::uuid, 5, 0)
    `;

    try {
      await expect(completePhysicalSale("MANAGER").execute(saleCommand({
        idempotencyKey: "cross-tenant-product",
        lines: [{ targetType: "PRODUCT", targetId: tenantBProductId, quantity: BigInt(1), selectedPriceTier: "RETAIL", expectedBaseUnitPrice: php(700), manualDiscountPerUnit: php(0) }],
        payments: [{ method: "CASH", amount: php(700), externalReference: null }],
      }))).rejects.toMatchObject({ code: "TARGET_NOT_FOUND" });
      await expect(completePhysicalSale("MANAGER").execute(saleCommand({
        idempotencyKey: "cross-tenant-bundle",
        lines: [{ targetType: "BUNDLE", targetId: tenantBBundleId, quantity: BigInt(1), selectedPriceTier: "RETAIL", expectedBaseUnitPrice: php(1200), manualDiscountPerUnit: php(0) }],
        payments: [{ method: "CASH", amount: php(1200), externalReference: null }],
      }))).rejects.toMatchObject({ code: "TARGET_NOT_FOUND" });

      const crossTenantEffects = await database().sql`
        select
          (select count(*) from public.orders where business_id = ${tenantBId}::uuid)::int as orders,
          (select count(*) from public.order_items where business_id = ${tenantBId}::uuid)::int as items,
          (select count(*) from public.payments where business_id = ${tenantBId}::uuid)::int as payments,
          (select count(*) from public.stock_movements where business_id = ${tenantBId}::uuid)::int as movements,
          (select count(*) from public.outbox_events where business_id = ${tenantBId}::uuid)::int as outbox,
          (select count(*) from public.idempotency_records where business_id = ${tenantBId}::uuid)::int as idempotency,
          (select on_hand_quantity from public.inventory_positions where business_id = ${tenantBId}::uuid and product_id = ${tenantBProductId}::uuid) as on_hand
      `;
      expect(crossTenantEffects).toEqual([{ orders: 0, items: 0, payments: 0, movements: 0, outbox: 0, idempotency: 0, on_hand: "5" }]);
    } finally {
      await database().sql`delete from public.stock_reservations where business_id = ${tenantBId}::uuid`;
      await database().sql`delete from public.outbox_events where business_id = ${tenantBId}::uuid`;
      await database().sql`delete from public.stock_movements where business_id = ${tenantBId}::uuid`;
      await database().sql`delete from public.idempotency_records where business_id = ${tenantBId}::uuid`;
      await database().sql`delete from public.inventory_positions where business_id = ${tenantBId}::uuid`;
      await database().sql.begin(async (client) => {
        await client.unsafe("select set_config('request.jwt.claim.sub', $1, true)", [managerActor]);
        await client.unsafe(
          "update public.products set status = 'INACTIVE', archived_at = now() where business_id = $1::uuid",
          [tenantBId],
        );
        await client.unsafe(
          "update public.bundles set status = 'INACTIVE', archived_at = now() where business_id = $1::uuid",
          [tenantBId],
        );
      });
      await database().sql`delete from public.businesses where id = ${tenantBId}::uuid`;
    }
  });

  it("enforces the Cashier zero-discount rule in the trusted order_items RLS path", async () => {
    await resetTenant();
    const positiveCashierOrderId = randomUUID();
    await expect(runtimeDatabase().sql.begin(async (client) => {
      await client.unsafe("set local role inventory_app");
      await client.unsafe("select set_config('request.jwt.claim.sub', $1, true)", [cashierActor]);
      await client.unsafe("select set_config('request.sales_internal_operation', 'sales.complete-physical-sale', true)");
      await client.unsafe(
        `insert into public.orders (
          id, business_id, location_id, channel, payment_terms, fulfillment_status,
          total_amount_minor, total_amount_currency, created_by, fulfilled_at
        ) values ($1::uuid, $2::uuid, $3::uuid, 'PHYSICAL_STORE', 'PAY_NOW', 'FULFILLED', 900, 'PHP', $4::uuid, now())`,
        [positiveCashierOrderId, businessId, locationId, cashierActor],
      );
      await client.unsafe(
        `insert into public.order_items (
          id, business_id, order_id, target_type, target_id, name_snapshot, sku_snapshot,
          quantity, selected_price_tier, base_unit_price_minor, base_unit_price_currency,
          manual_discount_per_unit_minor, manual_discount_per_unit_currency,
          final_unit_price_minor, final_unit_price_currency, line_total_minor, line_total_currency
        ) values ($1::uuid, $2::uuid, $3::uuid, 'PRODUCT', $4::uuid, 'Sale Product A', 'SALE-A', 1, 'RETAIL', 1000, 'PHP', 100, 'PHP', 900, 'PHP', 900, 'PHP')`,
        [randomUUID(), businessId, positiveCashierOrderId, productA],
      );
    })).rejects.toThrow(/row-level security policy for table "order_items"/iu);

    const zeroDiscountOrderId = randomUUID();
    await runtimeDatabase().sql.begin(async (client) => {
      await client.unsafe("set local role inventory_app");
      await client.unsafe("select set_config('request.jwt.claim.sub', $1, true)", [cashierActor]);
      await client.unsafe("select set_config('request.sales_internal_operation', 'sales.complete-physical-sale', true)");
      await client.unsafe(
        `insert into public.orders (
          id, business_id, location_id, channel, payment_terms, fulfillment_status,
          total_amount_minor, total_amount_currency, created_by, fulfilled_at
        ) values ($1::uuid, $2::uuid, $3::uuid, 'PHYSICAL_STORE', 'PAY_NOW', 'FULFILLED', 1000, 'PHP', $4::uuid, now())`,
        [zeroDiscountOrderId, businessId, locationId, cashierActor],
      );
      await client.unsafe(
        `insert into public.order_items (
          id, business_id, order_id, target_type, target_id, name_snapshot, sku_snapshot,
          quantity, selected_price_tier, base_unit_price_minor, base_unit_price_currency,
          manual_discount_per_unit_minor, manual_discount_per_unit_currency,
          final_unit_price_minor, final_unit_price_currency, line_total_minor, line_total_currency
        ) values ($1::uuid, $2::uuid, $3::uuid, 'PRODUCT', $4::uuid, 'Sale Product A', 'SALE-A', 1, 'RETAIL', 1000, 'PHP', 0, 'PHP', 1000, 'PHP', 1000, 'PHP')`,
        [randomUUID(), businessId, zeroDiscountOrderId, productA],
      );
    });

    const managerOrderId = randomUUID();
    await runtimeDatabase().sql.begin(async (client) => {
      await client.unsafe("set local role inventory_app");
      await client.unsafe("select set_config('request.jwt.claim.sub', $1, true)", [managerActor]);
      await client.unsafe("select set_config('request.sales_internal_operation', 'sales.complete-physical-sale', true)");
      await client.unsafe(
        `insert into public.orders (
          id, business_id, location_id, channel, payment_terms, fulfillment_status,
          total_amount_minor, total_amount_currency, created_by, fulfilled_at
        ) values ($1::uuid, $2::uuid, $3::uuid, 'PHYSICAL_STORE', 'PAY_NOW', 'FULFILLED', 900, 'PHP', $4::uuid, now())`,
        [managerOrderId, businessId, locationId, managerActor],
      );
      await client.unsafe(
        `insert into public.order_items (
          id, business_id, order_id, target_type, target_id, name_snapshot, sku_snapshot,
          quantity, selected_price_tier, base_unit_price_minor, base_unit_price_currency,
          manual_discount_per_unit_minor, manual_discount_per_unit_currency,
          final_unit_price_minor, final_unit_price_currency, line_total_minor, line_total_currency
        ) values ($1::uuid, $2::uuid, $3::uuid, 'PRODUCT', $4::uuid, 'Sale Product A', 'SALE-A', 1, 'RETAIL', 1000, 'PHP', 100, 'PHP', 900, 'PHP', 900, 'PHP')`,
        [randomUUID(), businessId, managerOrderId, productA],
      );
    });

    const ownerOrderId = randomUUID();
    await runtimeDatabase().sql.begin(async (client) => {
      await client.unsafe("set local role inventory_app");
      await client.unsafe("select set_config('request.jwt.claim.sub', $1, true)", [ownerActor]);
      await client.unsafe("select set_config('request.sales_internal_operation', 'sales.complete-physical-sale', true)");
      await client.unsafe(
        `insert into public.orders (
          id, business_id, location_id, channel, payment_terms, fulfillment_status,
          total_amount_minor, total_amount_currency, created_by, fulfilled_at
        ) values ($1::uuid, $2::uuid, $3::uuid, 'PHYSICAL_STORE', 'PAY_NOW', 'FULFILLED', 900, 'PHP', $4::uuid, now())`,
        [ownerOrderId, businessId, locationId, ownerActor],
      );
      await client.unsafe(
        `insert into public.order_items (
          id, business_id, order_id, target_type, target_id, name_snapshot, sku_snapshot,
          quantity, selected_price_tier, base_unit_price_minor, base_unit_price_currency,
          manual_discount_per_unit_minor, manual_discount_per_unit_currency,
          final_unit_price_minor, final_unit_price_currency, line_total_minor, line_total_currency
        ) values ($1::uuid, $2::uuid, $3::uuid, 'PRODUCT', $4::uuid, 'Sale Product A', 'SALE-A', 1, 'RETAIL', 1000, 'PHP', 100, 'PHP', 900, 'PHP', 900, 'PHP')`,
        [randomUUID(), businessId, ownerOrderId, productA],
      );
    });
    expect(await database().sql`select count(*)::int as count from public.orders where id in (${positiveCashierOrderId}::uuid, ${zeroDiscountOrderId}::uuid, ${managerOrderId}::uuid, ${ownerOrderId}::uuid)`).toEqual([{ count: 3 }]);
  });

  it("protects Sales base tables from direct authenticated mutation/read and restores the Inventory marker", async () => {
    await resetTenant();
    await receive(productA, 1);
    await completePhysicalSale("CASHIER").execute(saleCommand({ idempotencyKey: "security-sale", lines: [{ ...saleCommand().lines[0]!, quantity: BigInt(1) }], payments: [{ method: "CASH", amount: php(1000), externalReference: null }] }));
    const acl = await database().sql`
      select has_table_privilege('authenticated', 'public.orders', 'INSERT') as orders_insert,
             has_table_privilege('authenticated', 'public.order_items', 'SELECT') as items_select,
             has_table_privilege('authenticated', 'public.payments', 'INSERT') as payments_insert
    `;
    expect(acl).toEqual([{ orders_insert: false, items_select: false, payments_insert: false }]);
    await expect(database().sql.begin(async (transaction) => {
      await transaction.unsafe("set local role authenticated");
      await transaction.unsafe("insert into public.payments (business_id, order_id, method, amount_minor, amount_currency, recorded_by) values ($1::uuid, $2::uuid, 'CASH', 1, 'PHP', $3::uuid)", [businessId, randomUUID(), managerActor]);
    })).rejects.toThrow(/permission denied for table payments/iu);
    const marker = await runtimeDatabase().sql.begin(async (client) => {
      await client.unsafe("set local role inventory_app");
      await client.unsafe("select set_config('request.jwt.claim.sub', $1, true)", [cashierActor]);
      return client.unsafe("select current_setting('request.inventory_internal_operation', true) as value");
    });
    expect(marker[0]?.value).not.toBe("inventory.fulfill-available");
  });
});
