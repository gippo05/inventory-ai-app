import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  CancelWholesaleOrder,
  CreateWholesaleOrder,
  FulfillWholesaleOrder,
  CompletePhysicalSale,
  DrizzleSalesRepositoryFactory,
  DrizzleSalesQueryRepositoryFactory,
  RecordOrderPayment,
  SalesOrderQueryService,
  type CreateWholesaleOrderCommand,
} from "../../src/modules/sales";
import {
  asBundleId,
  asProductId,
  DrizzleCatalogRepositoryFactory,
  TransactionBoundCatalogCommerceReaderFactory,
  type ProductId,
} from "../../src/modules/catalog";
import {
  DrizzleInventoryRepositoryFactory,
  ReceiveStock,
  TransactionBoundInventoryCommerceWriterFactory,
  TransactionBoundWholesaleInventoryCommerceWriterFactory,
} from "../../src/modules/inventory";
import type { ExecutionContext } from "../../src/shared/primitives/execution-context";
import { asActorId, asBusinessId, asLocationId, asMembershipId } from "../../src/shared/primitives/identifiers";
import { Money } from "../../src/shared/primitives/money";
import { createDatabaseConnection, createVerifiedRuntimeDatabaseConnection, type DatabaseConnection } from "../../src/shared/infrastructure/database/client";
import { DrizzleTransactionManager } from "../../src/shared/infrastructure/database/transaction-manager";

const php = (minor: number | string) => Money.fromMinorUnits(BigInt(minor), "PHP");

interface WholesaleCounts {
  readonly orders: number;
  readonly items: number;
  readonly payments: number;
  readonly reservations: number;
  readonly movements: number;
  readonly outbox: number;
  readonly idempotency: number;
}

interface WholesaleStockSnapshot {
  readonly onHand: string;
  readonly reserved: string;
  readonly available: string;
}

interface ReservationSummaryRow {
  readonly product_id: string;
  readonly quantity: string;
  readonly source_namespace: string;
  readonly source_reference: string;
  readonly source_line_reference: string;
  readonly status: string;
}

function compareReservationSummary(
  left: { readonly product_id: string; readonly quantity: string },
  right: { readonly product_id: string; readonly quantity: string },
): number {
  return String(left.product_id).localeCompare(String(right.product_id)) || String(left.quantity).localeCompare(String(right.quantity));
}

describe("Sprint 3F Wholesale authoritative workflow PostgreSQL integration", () => {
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

  function context(role: "OWNER" | "MANAGER" | "CASHIER" = "MANAGER"): ExecutionContext {
    return {
      actorId: role === "OWNER" ? ownerActor : role === "CASHIER" ? cashierActor : managerActor,
      businessId,
      locationId,
      membershipId: asMembershipId(
        role === "OWNER" ? ownerMembershipId : role === "CASHIER" ? cashierMembershipId : managerMembershipId,
      ),
      role,
    };
  }

  function services(
    role: "OWNER" | "MANAGER" | "CASHIER" = "MANAGER",
    selectedContext: ExecutionContext = context(role),
  ) {
    const transactions = new DrizzleTransactionManager(runtimeDatabase());
    const contexts = { getExecutionContext: () => Promise.resolve(selectedContext) };
    const salesRepositories = new DrizzleSalesRepositoryFactory();
    const catalogReaders = new TransactionBoundCatalogCommerceReaderFactory(new DrizzleCatalogRepositoryFactory());
    const wholesaleInventoryWriters = new TransactionBoundWholesaleInventoryCommerceWriterFactory(
      new DrizzleInventoryRepositoryFactory(),
    );
    return {
      create: new CreateWholesaleOrder(
        contexts,
        transactions,
        salesRepositories,
        catalogReaders,
        wholesaleInventoryWriters,
      ),
      fulfill: new FulfillWholesaleOrder(
        contexts,
        transactions,
        salesRepositories,
        wholesaleInventoryWriters,
      ),
      cancel: new CancelWholesaleOrder(
        contexts,
        transactions,
        salesRepositories,
        wholesaleInventoryWriters,
      ),
      record: new RecordOrderPayment(
        contexts,
        transactions,
        salesRepositories,
      ),
      queries: new SalesOrderQueryService(
        contexts,
        transactions,
        new DrizzleSalesQueryRepositoryFactory(),
      ),
    };
  }

  function completePhysicalSale(role: "OWNER" | "MANAGER" | "CASHIER" = "CASHIER"): CompletePhysicalSale {
    const transactions = new DrizzleTransactionManager(runtimeDatabase());
    return new CompletePhysicalSale(
      { getExecutionContext: () => Promise.resolve(context(role)) },
      transactions,
      new DrizzleSalesRepositoryFactory(),
      new TransactionBoundCatalogCommerceReaderFactory(new DrizzleCatalogRepositoryFactory()),
      new TransactionBoundInventoryCommerceWriterFactory(new DrizzleInventoryRepositoryFactory()),
    );
  }

  function productLine(
    productId: ProductId = productA,
    quantity: bigint = BigInt(1),
    price: number | string = 1000,
    discount: number | string = 0,
  ): CreateWholesaleOrderCommand["lines"][number] {
    return {
      targetType: "PRODUCT",
      targetId: productId,
      quantity,
      negotiatedBaseUnitPrice: php(price),
      manualDiscountPerUnit: php(discount),
    };
  }

  function bundleLine(
    quantity: bigint = BigInt(1),
    price: number | string = 2000,
  ): CreateWholesaleOrderCommand["lines"][number] {
    return {
      targetType: "BUNDLE",
      targetId: bundleId,
      quantity,
      negotiatedBaseUnitPrice: php(price),
      manualDiscountPerUnit: php(0),
    };
  }

  function createCommand(overrides: Partial<CreateWholesaleOrderCommand> = {}): CreateWholesaleOrderCommand {
    return {
      idempotencyKey: randomUUID(),
      paymentTerms: "COD",
      lines: [productLine()],
      payments: [],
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

  async function resetCommerceData(): Promise<void> {
    await database().sql`delete from public.stock_reservations where business_id = ${businessId}::uuid`;
    await database().sql`delete from public.orders where business_id = ${businessId}::uuid`;
    await database().sql`delete from public.outbox_events where business_id = ${businessId}::uuid`;
    await database().sql`delete from public.stock_movements where business_id = ${businessId}::uuid`;
    await database().sql`delete from public.idempotency_records where business_id = ${businessId}::uuid`;
    await database().sql`delete from public.inventory_positions where business_id = ${businessId}::uuid`;
    await database().sql`delete from public.bundle_components where business_id = ${businessId}::uuid and bundle_id = ${bundleId}::uuid`;
    await database().sql`
      insert into public.bundle_components (business_id, bundle_id, product_id, required_quantity)
      values
        (${businessId}::uuid, ${bundleId}::uuid, ${productA}::uuid, 1),
        (${businessId}::uuid, ${bundleId}::uuid, ${productB}::uuid, 2)
    `;
  }

  async function counts(): Promise<WholesaleCounts> {
    const rows = await database().sql<WholesaleCounts[]>`
      select
        (select count(*) from public.orders where business_id = ${businessId}::uuid)::int as orders,
        (select count(*) from public.order_items where business_id = ${businessId}::uuid)::int as items,
        (select count(*) from public.payments where business_id = ${businessId}::uuid)::int as payments,
        (select count(*) from public.stock_reservations where business_id = ${businessId}::uuid)::int as reservations,
        (select count(*) from public.stock_movements where business_id = ${businessId}::uuid)::int as movements,
        (select count(*) from public.outbox_events where business_id = ${businessId}::uuid)::int as outbox,
        (select count(*) from public.idempotency_records where business_id = ${businessId}::uuid)::int as idempotency
    `;
    const row = rows[0];
    if (!row) throw new Error("Expected wholesale counts row");
    return row;
  }

  async function stock(productId: ProductId): Promise<WholesaleStockSnapshot> {
    const rows = await database().sql<WholesaleStockSnapshot[]>`
      select on_hand_quantity as "onHand", reserved_quantity as "reserved",
             on_hand_quantity - reserved_quantity as "available"
        from public.inventory_positions
       where business_id = ${businessId}::uuid
         and location_id = ${locationId}::uuid
         and product_id = ${productId}::uuid
    `;
    const row = rows[0];
    if (!row) throw new Error(`Expected inventory position for product ${productId}`);
    return row;
  }

  async function setupTenant(): Promise<void> {
    await database().sql`
      insert into auth.users (
        id, aud, role, email, email_confirmed_at, created_at, updated_at,
        raw_app_meta_data, raw_user_meta_data
      ) values
        (${ownerActor}::uuid, 'authenticated', 'authenticated', ${`wholesale-owner-${ownerActor}@example.test`}, now(), now(), now(), '{}'::jsonb, '{}'::jsonb),
        (${managerActor}::uuid, 'authenticated', 'authenticated', ${`wholesale-manager-${managerActor}@example.test`}, now(), now(), now(), '{}'::jsonb, '{}'::jsonb),
        (${cashierActor}::uuid, 'authenticated', 'authenticated', ${`wholesale-cashier-${cashierActor}@example.test`}, now(), now(), now(), '{}'::jsonb, '{}'::jsonb)
    `;
    await database().sql.begin(async (client) => {
      await client.unsafe("select set_config('request.jwt.claim.sub', $1, true)", [ownerActor]);
      await client.unsafe(
        `insert into public.businesses (id, name, created_by)
         values ($1::uuid, 'Wholesale Test Business', $2::uuid)`,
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
      values (${locationId}::uuid, ${businessId}::uuid, 'Wholesale Location', true)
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
          ($1::uuid, $2::uuid, 'WHOLESALE-A', 'wholesale-a', 'Wholesale Product A', 'Test', 'ACTIVE', 600, 'PHP', 999, 'PHP', 888, 'PHP'),
          ($3::uuid, $2::uuid, 'WHOLESALE-B', 'wholesale-b', 'Wholesale Product B', 'Test', 'ACTIVE', 300, 'PHP', 499, 'PHP', 444, 'PHP')`,
        [productA, businessId, productB],
      );
      await client.unsafe(
        `insert into public.bundles (
          id, business_id, sku, sku_normalized, name, status,
          current_retail_price_minor, current_retail_price_currency,
          current_technician_price_minor, current_technician_price_currency
        ) values ($1::uuid, $2::uuid, 'WHOLESALE-BUNDLE', 'wholesale-bundle', 'Wholesale Bundle', 'ACTIVE', 2100, 'PHP', 1800, 'PHP')`,
        [bundleId, businessId],
      );
      await client.unsafe(
        `insert into public.bundle_components (business_id, bundle_id, product_id, required_quantity)
         values ($1::uuid, $2::uuid, $3::uuid, 1), ($1::uuid, $2::uuid, $4::uuid, 2)`,
        [businessId, bundleId, productA, productB],
      );
    });

    await database().sql.begin(async (client) => {
      await client.unsafe("select set_config('request.jwt.claim.sub', $1, true)", [managerActor]);
      await client.unsafe(
        `insert into public.businesses (id, name, created_by)
         values ($1::uuid, 'Wholesale Foreign Business', $2::uuid)`,
        [tenantBId, managerActor],
      );
      await client.unsafe(
        `insert into public.business_memberships (business_id, user_id, role, is_active)
         values ($1::uuid, $2::uuid, 'OWNER', true)`,
        [tenantBId, managerActor],
      );
      await client.unsafe(
        `insert into public.locations (id, business_id, name, is_active)
         values ($1::uuid, $2::uuid, 'Foreign Location', true)`,
        [tenantBLocationId, tenantBId],
      );
      await client.unsafe(
        `insert into public.products (id, business_id, sku, sku_normalized, name, category, status)
         values ($1::uuid, $2::uuid, 'FOREIGN-PRODUCT', 'foreign-product', 'Foreign Product', 'Test', 'ACTIVE')`,
        [tenantBProductId, tenantBId],
      );
      await client.unsafe(
        `insert into public.bundles (id, business_id, sku, sku_normalized, name, status)
         values ($1::uuid, $2::uuid, 'FOREIGN-BUNDLE', 'foreign-bundle', 'Foreign Bundle', 'ACTIVE')`,
        [tenantBBundleId, tenantBId],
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
    admin = createDatabaseConnection(undefined, { max: 8 });
    await setupTenant();
    runtimeRoleName = `wholesale_runtime_${randomUUID().replaceAll("-", "")}`;
    const password = randomUUID();
    await database().sql.unsafe(
      `create role ${runtimeRoleName} login nosuperuser nocreatedb nocreaterole noinherit noreplication nobypassrls password '${password}'`,
    );
    await database().sql.unsafe(`grant inventory_app to ${runtimeRoleName} with inherit false, set true`);
    runtime = await createVerifiedRuntimeDatabaseConnection(
      `postgresql://${runtimeRoleName}:${password}@127.0.0.1:54322/postgres`,
      { max: 16 },
    );
  });

  beforeEach(async () => {
    await resetCommerceData();
  });

  afterAll(async () => {
    await runtime?.close();
    runtime = undefined;
    if (!admin) return;
    await database().sql`delete from public.stock_reservations where business_id = ${businessId}::uuid`;
    await database().sql`delete from public.orders where business_id = ${businessId}::uuid`;
    await database().sql`delete from public.outbox_events where business_id in (${businessId}::uuid, ${tenantBId}::uuid)`;
    await database().sql`delete from public.stock_movements where business_id = ${businessId}::uuid`;
    await database().sql`delete from public.idempotency_records where business_id = ${businessId}::uuid`;
    await database().sql`delete from public.inventory_positions where business_id = ${businessId}::uuid`;
    await database().sql`delete from public.businesses where id in (${businessId}::uuid, ${tenantBId}::uuid)`;
    if (runtimeRoleName) await database().sql.unsafe(`drop role if exists ${runtimeRoleName}`);
    await database().sql`delete from auth.users where id in (${ownerActor}::uuid, ${managerActor}::uuid, ${cashierActor}::uuid)`;
    await database().close();
    admin = undefined;
  });

  it("creates Owner and Manager Product Wholesale orders with negotiated PHP snapshots", async () => {
    await receive(productA, 4);
    const owner = services("OWNER").create;
    const manager = services("MANAGER").create;

    const ownerResult = await owner.execute(createCommand({
      idempotencyKey: "owner-product",
      paymentTerms: "PAY_NOW",
      lines: [productLine(productA, BigInt(2), 1234, 34)],
      payments: [{ method: "CASH", amount: php(2400), externalReference: "cash-ref" }],
    }));
    const managerResult = await manager.execute(createCommand({
      idempotencyKey: "manager-product",
      paymentTerms: "PAY_NOW",
      lines: [productLine(productA, BigInt(1), 777)],
      payments: [{ method: "GCASH", amount: php(777), externalReference: null }],
    }));

    expect(ownerResult.channel).toBe("WHOLESALE");
    expect(ownerResult.fulfillmentStatus).toBe("RESERVED");
    expect(ownerResult.totalAmount).toEqual(php(2400));
    expect(ownerResult.items[0]).toMatchObject({
      selectedPriceTier: null,
      baseUnitPrice: php(1234),
      manualDiscountPerUnit: php(34),
      finalUnitPrice: php(1200),
      lineTotal: php(2400),
    });
    expect(managerResult.totalAmount).toEqual(php(777));

    const rows = await database().sql`
      select channel::text, payment_terms::text, fulfillment_status::text,
             total_amount_minor, fulfilled_at is null as "unfulfilled"
        from public.orders where business_id = ${businessId}::uuid
       order by created_at, id
    `;
    expect(rows).toEqual([
      { channel: "WHOLESALE", payment_terms: "PAY_NOW", fulfillment_status: "RESERVED", total_amount_minor: "2400", unfulfilled: true },
      { channel: "WHOLESALE", payment_terms: "PAY_NOW", fulfillment_status: "RESERVED", total_amount_minor: "777", unfulfilled: true },
    ]);
    const item = await database().sql`
      select selected_price_tier::text, base_unit_price_minor,
             manual_discount_per_unit_minor, final_unit_price_minor,
             line_total_minor, unit_cost_snapshot_minor, bundle_components_snapshot
        from public.order_items where business_id = ${businessId}::uuid
       order by created_at, id
    `;
    expect(item).toEqual([
      { selected_price_tier: null, base_unit_price_minor: "1234", manual_discount_per_unit_minor: "34", final_unit_price_minor: "1200", line_total_minor: "2400", unit_cost_snapshot_minor: "600", bundle_components_snapshot: null },
      { selected_price_tier: null, base_unit_price_minor: "777", manual_discount_per_unit_minor: "0", final_unit_price_minor: "777", line_total_minor: "777", unit_cost_snapshot_minor: "600", bundle_components_snapshot: null },
    ]);
    expect((await stock(productA)).reserved).toBe("3");
    expect((await database().sql`select count(*)::int as count from public.stock_movements where business_id = ${businessId}::uuid and movement_type::text = 'SALE_SHIPMENT'`)[0]?.count).toBe(0);
  });

  it("provides server-paginated derived Order reads with role-safe cost projection", async () => {
    await receive(productA, 2);
    const created = await services("MANAGER").create.execute(createCommand({
      idempotencyKey: "order-query-projection",
      paymentTerms: "COD",
      lines: [productLine(productA, BigInt(1), 1234, 34)],
      payments: [],
    }));

    const page = await services("CASHIER").queries.listOrders({
      businessId,
      locationId,
      page: 1,
      pageSize: 1,
      filters: {
        search: created.orderId,
        channel: "WHOLESALE",
        paymentStatus: "UNPAID",
      },
    });
    expect(page).toMatchObject({ page: 1, pageSize: 1, totalRows: 1, hasNextPage: false });
    expect(page.rows[0]).toMatchObject({
      id: created.orderId,
      paymentStatus: "UNPAID",
      totalAmount: php(1200),
      paidAmount: php(0),
      outstandingAmount: php(1200),
    });

    const ownerDetail = await services("OWNER").queries.getOrderDetail({ businessId, locationId, orderId: created.orderId });
    const cashierDetail = await services("CASHIER").queries.getOrderDetail({ businessId, locationId, orderId: created.orderId });
    expect(ownerDetail.canViewCost).toBe(true);
    expect(ownerDetail.items[0]?.unitCostSnapshot).toEqual(php(600));
    expect(cashierDetail.canViewCost).toBe(false);
    expect(cashierDetail.items[0]?.unitCostSnapshot).toBeNull();
  });

  it("supports COD and CREDIT_AR with no fake deferred Payment rows and partial actual payment", async () => {
    await receive(productA, 10);
    const create = services("MANAGER").create;
    const unpaidCod = await create.execute(createCommand({ idempotencyKey: "cod-unpaid", paymentTerms: "COD", payments: [] }));
    const partialCod = await create.execute(createCommand({
      idempotencyKey: "cod-partial",
      paymentTerms: "COD",
      payments: [{ method: "CASH", amount: php(400), externalReference: null }],
    }));
    const unpaidCredit = await create.execute(createCommand({ idempotencyKey: "credit-unpaid", paymentTerms: "CREDIT_AR", payments: [] }));
    const partialCredit = await create.execute(createCommand({
      idempotencyKey: "credit-partial",
      paymentTerms: "CREDIT_AR",
      payments: [{ method: "BANK_TRANSFER", amount: php(250), externalReference: "bank-1" }],
    }));

    expect(unpaidCod).toMatchObject({ paymentTerms: "COD", paymentStatus: "UNPAID", paidAmount: php(0), outstandingAmount: php(1000) });
    expect(partialCod).toMatchObject({ paymentTerms: "COD", paymentStatus: "PARTIALLY_PAID", paidAmount: php(400), outstandingAmount: php(600) });
    expect(unpaidCredit).toMatchObject({ paymentTerms: "CREDIT_AR", paymentStatus: "UNPAID", paidAmount: php(0), outstandingAmount: php(1000) });
    expect(partialCredit).toMatchObject({ paymentTerms: "CREDIT_AR", paymentStatus: "PARTIALLY_PAID", paidAmount: php(250), outstandingAmount: php(750) });
    const rows = await database().sql`
      select count(*)::int as payments,
             count(*) filter (where method::text in ('COD', 'CREDIT_AR'))::int as fake_deferred
        from public.payments where business_id = ${businessId}::uuid
    `;
    expect(rows).toEqual([{ payments: 2, fake_deferred: 0 }]);
  });

  it("expands a Bundle into exact Product reservations while retaining typed same-UUID order lines", async () => {
    await receive(productA, 4);
    await receive(productB, 6);
    const result = await services("OWNER").create.execute(createCommand({
      idempotencyKey: "typed-product-bundle",
      paymentTerms: "CREDIT_AR",
      lines: [
        productLine(productB, BigInt(1), 100),
        bundleLine(BigInt(1), 200),
      ],
    }));

    expect(result.items.map((item) => [item.targetType, item.targetId, item.selectedPriceTier])).toEqual([
      ["PRODUCT", productB, null],
      ["BUNDLE", bundleId, null],
    ]);
    expect(result.items[1]?.bundleComponentsSnapshot?.map((component) => `${component.productId}:${component.requiredQuantity.toString()}`).toSorted()).toEqual([
      `${productA}:1`,
      `${productB}:2`,
    ].toSorted());
    const reservations = await database().sql<ReservationSummaryRow[]>`
      select product_id, quantity, source_namespace, source_reference, source_line_reference, status
        from public.stock_reservations
       where business_id = ${businessId}::uuid
       order by product_id, source_line_reference
    `;
    expect(reservations).toHaveLength(3);
    expect(reservations.map((row) => ({ product_id: row.product_id, quantity: row.quantity, status: row.status })).toSorted(compareReservationSummary)).toEqual([
      { product_id: productA, quantity: "1", status: "ACTIVE" },
      { product_id: productB, quantity: "1", status: "ACTIVE" },
      { product_id: productB, quantity: "2", status: "ACTIVE" },
    ].toSorted(compareReservationSummary));
    expect(reservations.map((row) => [row.source_namespace, row.source_reference])).toEqual(
      Array.from({ length: 3 }, () => ["sales.wholesale-order", result.orderId]),
    );
    expect((await stock(productA)).onHand).toBe("4");
    expect((await stock(productA)).reserved).toBe("1");
    expect((await stock(productB)).reserved).toBe("3");
    expect((await database().sql`select count(*)::int as count from public.stock_movements where business_id = ${businessId}::uuid and movement_type::text = 'SALE_SHIPMENT'`)[0]?.count).toBe(0);
  });

  it("rolls back insufficient stock and PAY_NOW payment validation without residue", async () => {
    await receive(productA, 1);
    await expect(services("MANAGER").create.execute(createCommand({
      idempotencyKey: "insufficient-wholesale",
      lines: [productLine(productA, BigInt(2), 1000)],
    }))).rejects.toMatchObject({ code: "INSUFFICIENT_AVAILABLE" });
    await expect(services("MANAGER").create.execute(createCommand({
      idempotencyKey: "underpay-wholesale",
      paymentTerms: "PAY_NOW",
      payments: [{ method: "CASH", amount: php(999), externalReference: null }],
    }))).rejects.toMatchObject({ code: "INSUFFICIENT_PAYMENT" });
    await expect(services("MANAGER").create.execute(createCommand({
      idempotencyKey: "overpay-wholesale",
      paymentTerms: "PAY_NOW",
      payments: [{ method: "CASH", amount: php(1001), externalReference: null }],
    }))).rejects.toMatchObject({ code: "OVERPAYMENT_NOT_SUPPORTED" });

    expect(await counts()).toEqual({ orders: 0, items: 0, payments: 0, reservations: 0, movements: 1, outbox: 1, idempotency: 1 });
    expect(await stock(productA)).toEqual({ onHand: "1", reserved: "0", available: "1" });
  });

  it("rejects cross-tenant Product and Bundle targets before authoritative effects", async () => {
    await receive(productA, 2);
    await expect(services("OWNER").create.execute(createCommand({
      idempotencyKey: "foreign-product",
      lines: [productLine(tenantBProductId, BigInt(1), 100)],
    }))).rejects.toMatchObject({ code: "TARGET_NOT_FOUND" });
    await expect(services("OWNER").create.execute(createCommand({
      idempotencyKey: "foreign-bundle",
      lines: [{
        targetType: "BUNDLE",
        targetId: tenantBBundleId,
        quantity: BigInt(1),
        negotiatedBaseUnitPrice: php(100),
        manualDiscountPerUnit: php(0),
      }],
    }))).rejects.toMatchObject({ code: "TARGET_NOT_FOUND" });
    expect((await counts()).orders).toBe(0);
    expect((await stock(productA)).reserved).toBe("0");
  });

  it("replays sequential CreateWholesaleOrder and rejects semantic idempotency conflict", async () => {
    await receive(productA, 3);
    const create = services("MANAGER").create;
    const first = await create.execute(createCommand({ idempotencyKey: "create-replay" }));
    const replay = await create.execute(createCommand({ idempotencyKey: "create-replay" }));
    expect(replay).toEqual(first);
    await expect(create.execute(createCommand({
      idempotencyKey: "create-replay",
      lines: [productLine(productA, BigInt(1), 1001)],
    }))).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
    expect((await counts()).orders).toBe(1);
    expect((await counts()).reservations).toBe(1);
    expect((await counts()).outbox).toBe(2);
  });

  it("collapses concurrent identical CreateWholesaleOrder calls to one order and reservation", async () => {
    await receive(productA, 2);
    const command = createCommand({ idempotencyKey: "concurrent-create" });
    const results = await Promise.all([
      services("OWNER").create.execute(command),
      services("OWNER").create.execute(command),
    ]);
    expect(results[0]?.orderId).toBe(results[1]?.orderId);
    expect((await counts()).orders).toBe(1);
    expect((await counts()).items).toBe(1);
    expect((await counts()).payments).toBe(0);
    expect((await counts()).reservations).toBe(1);
    expect((await counts()).outbox).toBe(2);
    expect((await counts()).idempotency).toBe(2);
  });

  it("allows exactly one competing reservation for the last Available unit", async () => {
    await receive(productA, 1);
    const results = await Promise.allSettled([
      services("OWNER").create.execute(createCommand({ idempotencyKey: "last-stock-a" })),
      services("MANAGER").create.execute(createCommand({ idempotencyKey: "last-stock-b" })),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    expect(await stock(productA)).toEqual({ onHand: "1", reserved: "1", available: "0" });
    expect((await counts()).orders).toBe(1);
    expect((await counts()).reservations).toBe(1);
  });

  it("uses deterministic Product lock order for reverse-order multi-line competition", async () => {
    await receive(productA, 1);
    await receive(productB, 1);
    const first = createCommand({
      idempotencyKey: "reverse-create-a",
      lines: [productLine(productA, BigInt(1), 100), productLine(productB, BigInt(1), 200)],
    });
    const second = createCommand({
      idempotencyKey: "reverse-create-b",
      lines: [productLine(productB, BigInt(1), 200), productLine(productA, BigInt(1), 100)],
    });
    const results = await Promise.allSettled([
      services("OWNER").create.execute(first),
      services("MANAGER").create.execute(second),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    expect(await stock(productA)).toEqual({ onHand: "1", reserved: "1", available: "0" });
    expect(await stock(productB)).toEqual({ onHand: "1", reserved: "1", available: "0" });
    expect((await counts()).orders).toBe(1);
    expect((await counts()).reservations).toBe(2);
  });

  it("fulfills a RESERVED Product order from exact reservations and preserves unpaid payment state", async () => {
    await receive(productA, 5);
    const created = await services("MANAGER").create.execute(createCommand({
      idempotencyKey: "fulfill-product-create",
      paymentTerms: "COD",
      lines: [productLine(productA, BigInt(2), 1000)],
      payments: [],
    }));
    expect(await stock(productA)).toEqual({ onHand: "5", reserved: "2", available: "3" });

    const result = await services("MANAGER").fulfill.execute({
      orderId: created.orderId,
      idempotencyKey: "fulfill-product",
    });
    expect(result).toMatchObject({
      orderId: created.orderId,
      channel: "WHOLESALE",
      fulfillmentStatus: "FULFILLED",
      paymentTerms: "COD",
      paymentStatus: "UNPAID",
      paidAmount: php(0),
      outstandingAmount: php(2000),
    });
    expect(await stock(productA)).toEqual({ onHand: "3", reserved: "0", available: "3" });
    const reservation = await database().sql`
      select status, consumed_stock_movement_id is not null as consumed
        from public.stock_reservations where source_reference = ${created.orderId}
    `;
    expect(reservation).toEqual([{ status: "CONSUMED", consumed: true }]);
    const movement = await database().sql`
       select movement_type::text, quantity_delta, on_hand_before, on_hand_after,
              reserved_after, available_after, operation_namespace
        from public.stock_movements
       where business_id = ${businessId}::uuid and product_id = ${productA}::uuid
       order by occurred_at, id
    `;
    expect(movement).toEqual([{ movement_type: "STOCK_RECEIVED", quantity_delta: "5", on_hand_before: "0", on_hand_after: "5", reserved_after: "0", available_after: "5", operation_namespace: "inventory.receive-stock" }, { movement_type: "SALE_SHIPMENT", quantity_delta: "-2", on_hand_before: "5", on_hand_after: "3", reserved_after: "0", available_after: "3", operation_namespace: "sales.fulfill-wholesale-order" }]);
    await expect(services("MANAGER").fulfill.execute({
      orderId: created.orderId,
      idempotencyKey: "fulfill-product-second-key",
    })).rejects.toMatchObject({ code: "INVALID_FULFILLMENT_STATE" });
  });

  it("fulfills a Bundle against its original component reservations after Catalog composition changes", async () => {
    await receive(productA, 2);
    await receive(productB, 2);
    const created = await services("OWNER").create.execute(createCommand({
      idempotencyKey: "fulfill-bundle-create",
      lines: [bundleLine(BigInt(1), 2000)],
    }));
    await database().sql`delete from public.bundle_components where business_id = ${businessId}::uuid and bundle_id = ${bundleId}::uuid`;
    await database().sql`
      insert into public.bundle_components (business_id, bundle_id, product_id, required_quantity)
      values (${businessId}::uuid, ${bundleId}::uuid, ${productA}::uuid, 2)
    `;

    const result = await services("OWNER").fulfill.execute({ orderId: created.orderId, idempotencyKey: "fulfill-bundle" });
    expect(result.fulfillmentStatus).toBe("FULFILLED");
    expect(await stock(productA)).toEqual({ onHand: "1", reserved: "0", available: "1" });
    expect(await stock(productB)).toEqual({ onHand: "0", reserved: "0", available: "0" });
    const movementRows = await database().sql`
      select product_id, quantity_delta, movement_type::text
        from public.stock_movements
       where business_id = ${businessId}::uuid and movement_type::text = 'SALE_SHIPMENT'
       order by product_id
    `;
    expect([...movementRows].toSorted((left, right) => String(left.product_id).localeCompare(String(right.product_id)))).toEqual([
      { product_id: productA, quantity_delta: "-1", movement_type: "SALE_SHIPMENT" },
      { product_id: productB, quantity_delta: "-2", movement_type: "SALE_SHIPMENT" },
    ].toSorted((left, right) => left.product_id.localeCompare(right.product_id)));
  });

  it("collapses concurrent FulfillWholesaleOrder calls to one transition and one shipment", async () => {
    await receive(productA, 1);
    const created = await services("MANAGER").create.execute(createCommand({ idempotencyKey: "fulfill-race-create" }));
    const results = await Promise.allSettled([
      services("MANAGER").fulfill.execute({ orderId: created.orderId, idempotencyKey: "fulfill-race" }),
      services("MANAGER").fulfill.execute({ orderId: created.orderId, idempotencyKey: "fulfill-race" }),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(2);
    expect((await database().sql`select count(*)::int as count from public.stock_movements where business_id = ${businessId}::uuid and movement_type::text = 'SALE_SHIPMENT'`)[0]?.count).toBe(1);
    expect((await database().sql`select count(*)::int as count from public.outbox_events where business_id = ${businessId}::uuid and event_type = 'sales.wholesale_order_fulfilled.v1'`)[0]?.count).toBe(1);
  });

  it("cancels a paid Wholesale order by releasing reservations without changing OnHand or Payments", async () => {
    await receive(productA, 3);
    const created = await services("OWNER").create.execute(createCommand({
      idempotencyKey: "cancel-paid-create",
      paymentTerms: "PAY_NOW",
      lines: [productLine(productA, BigInt(1), 1000)],
      payments: [{ method: "GCASH", amount: php(1000), externalReference: "actual-payment" }],
    }));
    const result = await services("OWNER").cancel.execute({ orderId: created.orderId, idempotencyKey: "cancel-paid" });

    expect(result).toMatchObject({
      orderId: created.orderId,
      fulfillmentStatus: "CANCELLED",
      paymentStatus: "PAID",
      paidAmount: php(1000),
      outstandingAmount: php(0),
    });
    expect(await stock(productA)).toEqual({ onHand: "3", reserved: "0", available: "3" });
    const rows = await database().sql`
      select (select count(*) from public.payments where order_id = ${created.orderId})::int as payments,
             (select count(*) from public.stock_movements where business_id = ${businessId}::uuid and movement_type::text = 'SALE_SHIPMENT')::int as shipments,
             (select status from public.stock_reservations where source_reference = ${created.orderId}) as reservation_status,
             (select fulfillment_status::text from public.orders where id = ${created.orderId}) as fulfillment_status
    `;
    expect(rows).toEqual([{ payments: 1, shipments: 0, reservation_status: "RELEASED", fulfillment_status: "CANCELLED" }]);
  });

  it("cancels a Bundle from exact original reservations and never creates a physical movement", async () => {
    await receive(productA, 2);
    await receive(productB, 2);
    const created = await services("MANAGER").create.execute(createCommand({
      idempotencyKey: "cancel-bundle-create",
      paymentTerms: "CREDIT_AR",
      lines: [bundleLine()],
    }));
    await database().sql`delete from public.bundle_components where business_id = ${businessId}::uuid and bundle_id = ${bundleId}::uuid`;
    await database().sql`
      insert into public.bundle_components (business_id, bundle_id, product_id, required_quantity)
      values (${businessId}::uuid, ${bundleId}::uuid, ${productA}::uuid, 4)
    `;
    await services("MANAGER").cancel.execute({ orderId: created.orderId, idempotencyKey: "cancel-bundle" });
    expect(await stock(productA)).toEqual({ onHand: "2", reserved: "0", available: "2" });
    expect(await stock(productB)).toEqual({ onHand: "2", reserved: "0", available: "2" });
    expect((await database().sql`select count(*)::int as count from public.stock_movements where business_id = ${businessId}::uuid and movement_type::text = 'SALE_SHIPMENT'`)[0]?.count).toBe(0);
    expect((await database().sql`select count(*)::int as count from public.stock_reservations where source_reference = ${created.orderId} and status = 'RELEASED'`)[0]?.count).toBe(2);
  });

  it("serializes concurrent Fulfill versus Cancel to one terminal effect", async () => {
    await receive(productA, 1);
    const created = await services("OWNER").create.execute(createCommand({ idempotencyKey: "lifecycle-race-create" }));
    const results = await Promise.allSettled([
      services("OWNER").fulfill.execute({ orderId: created.orderId, idempotencyKey: "lifecycle-fulfill" }),
      services("OWNER").cancel.execute({ orderId: created.orderId, idempotencyKey: "lifecycle-cancel" }),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    const order = await database().sql`select fulfillment_status::text from public.orders where id = ${created.orderId}`;
    expect(["FULFILLED", "CANCELLED"]).toContain(order[0]?.fulfillment_status);
    const effects = await database().sql`
      select
        (select count(*) from public.stock_movements where business_id = ${businessId}::uuid and movement_type::text = 'SALE_SHIPMENT')::int as shipments,
        (select status from public.stock_reservations where source_reference = ${created.orderId}) as reservation_status
    `;
    expect([
      { shipments: 1, reservation_status: "CONSUMED" },
      { shipments: 0, reservation_status: "RELEASED" },
    ]).toContainEqual(effects[0]);
  });

  it("denies Cashier Wholesale application and forged-marker mutations at the database boundary", async () => {
    await receive(productA, 2);
    const created = await services("MANAGER").create.execute(createCommand({ idempotencyKey: "rls-wholesale-order" }));
    const cashier = services("CASHIER");
    await expect(cashier.create.execute(createCommand({ idempotencyKey: "cashier-create" }))).rejects.toMatchObject({ code: "NOT_AUTHORIZED" });
    await expect(cashier.fulfill.execute({ orderId: created.orderId, idempotencyKey: "cashier-fulfill" })).rejects.toMatchObject({ code: "NOT_AUTHORIZED" });
    await expect(cashier.cancel.execute({ orderId: created.orderId, idempotencyKey: "cashier-cancel" })).rejects.toMatchObject({ code: "NOT_AUTHORIZED" });

    await expect(runtimeDatabase().sql.begin(async (client) => {
      await client.unsafe("set local role inventory_app");
      await client.unsafe("select set_config('request.jwt.claim.sub', $1, true)", [cashierActor]);
      await client.unsafe("select set_config('request.sales_internal_operation', 'sales.create-wholesale-order', true)");
      await client.unsafe(
        `insert into public.orders (
          id, business_id, location_id, channel, payment_terms, fulfillment_status,
          total_amount_minor, total_amount_currency, created_by
        ) values ($1::uuid, $2::uuid, $3::uuid, 'WHOLESALE', 'COD', 'RESERVED', 1, 'PHP', $4::uuid)`,
        [randomUUID(), businessId, locationId, cashierActor],
      );
    })).rejects.toThrow(/Wholesale order insert is not authorized/u);

    await expect(runtimeDatabase().sql.begin(async (client) => {
      await client.unsafe("set local role inventory_app");
      await client.unsafe("select set_config('request.jwt.claim.sub', $1, true)", [cashierActor]);
      await client.unsafe("select set_config('request.sales_internal_operation', 'sales.create-wholesale-order', true)");
      await client.unsafe(
        `insert into public.order_items (
          id, business_id, order_id, target_type, target_id, name_snapshot, sku_snapshot,
          quantity, selected_price_tier, base_unit_price_minor, base_unit_price_currency,
          manual_discount_per_unit_minor, manual_discount_per_unit_currency,
          final_unit_price_minor, final_unit_price_currency, line_total_minor, line_total_currency
        ) values ($1::uuid, $2::uuid, $3::uuid, 'PRODUCT', $4::uuid, 'Wholesale Product A', 'WHOLESALE-A',
          1, null, 100, 'PHP', 0, 'PHP', 100, 'PHP', 100, 'PHP')`,
        [randomUUID(), businessId, created.orderId, productA],
      );
    })).rejects.toThrow(/Wholesale order item insert is not authorized/u);

    await expect(runtimeDatabase().sql.begin(async (client) => {
      await client.unsafe("set local role inventory_app");
      await client.unsafe("select set_config('request.jwt.claim.sub', $1, true)", [cashierActor]);
      await client.unsafe("select set_config('request.sales_internal_operation', 'sales.create-wholesale-order', true)");
      await client.unsafe(
        `insert into public.payments (
          id, business_id, order_id, method, amount_minor, amount_currency, recorded_by
        ) values ($1::uuid, $2::uuid, $3::uuid, 'CASH', 1, 'PHP', $4::uuid)`,
        [randomUUID(), businessId, created.orderId, cashierActor],
      );
    })).rejects.toThrow(/Wholesale payment insert is not authorized/u);

    await runtimeDatabase().sql.begin(async (client) => {
      await client.unsafe("set local role inventory_app");
      await client.unsafe("select set_config('request.jwt.claim.sub', $1, true)", [cashierActor]);
      await client.unsafe("select set_config('request.sales_internal_operation', 'sales.fulfill-wholesale-order', true)");
      await client.unsafe(
        `update public.orders
            set fulfillment_status = 'FULFILLED', fulfilled_at = now()
          where id = $1::uuid and business_id = $2::uuid`,
        [created.orderId, businessId],
      );
    });
    expect((await database().sql`select fulfillment_status::text from public.orders where id = ${created.orderId}`)[0]?.fulfillment_status).toBe("RESERVED");

    const acl = await database().sql`
      select has_table_privilege('authenticated', 'public.orders', 'INSERT') as orders_insert,
             has_table_privilege('authenticated', 'public.order_items', 'INSERT') as items_insert,
             has_table_privilege('authenticated', 'public.payments', 'INSERT') as payments_insert
    `;
    expect(acl).toEqual([{ orders_insert: false, items_insert: false, payments_insert: false }]);
  });

  it("rejects immutable Wholesale facts and non-Wholesale lifecycle transitions under trusted markers", async () => {
    await receive(productA, 3);
    const created = await services("OWNER").create.execute(createCommand({ idempotencyKey: "guard-wholesale" }));
    await expect(runtimeDatabase().sql.begin(async (client) => {
      await client.unsafe("set local role inventory_app");
      await client.unsafe("select set_config('request.jwt.claim.sub', $1, true)", [ownerActor]);
      await client.unsafe("select set_config('request.sales_internal_operation', 'sales.fulfill-wholesale-order', true)");
      await client.unsafe(
        `update public.orders
            set total_amount_minor = 9999,
                fulfillment_status = 'FULFILLED',
                fulfilled_at = now()
          where id = $1::uuid and business_id = $2::uuid`,
        [created.orderId, businessId],
      );
    })).rejects.toThrow(/Wholesale order snapshots are immutable/u);

    const physical = await completePhysicalSale("CASHIER").execute({
      idempotencyKey: "physical-for-wholesale-guard",
      lines: [{
        targetType: "PRODUCT",
        targetId: productA,
        quantity: BigInt(1),
        selectedPriceTier: "RETAIL",
        expectedBaseUnitPrice: php(999),
        manualDiscountPerUnit: php(0),
      }],
      payments: [{ method: "CASH", amount: php(999), externalReference: null }],
    });
    await expect(services("OWNER").fulfill.execute({ orderId: physical.orderId, idempotencyKey: "physical-not-wholesale" })).rejects.toMatchObject({ code: "INVALID_FULFILLMENT_STATE" });
  });

  it("keeps authenticated browser writes closed and restores the Inventory marker in the same caller transaction", async () => {
    await receive(productA, 2);
    const acl = await database().sql`
      select has_table_privilege('authenticated', 'public.orders', 'INSERT') as orders_insert,
             has_table_privilege('authenticated', 'public.inventory_positions', 'UPDATE') as inventory_update
    `;
    expect(acl).toEqual([{ orders_insert: false, inventory_update: false }]);

    const transactions = new DrizzleTransactionManager(runtimeDatabase());
    await transactions.withinActorTransaction(ownerActor, async (transaction) => {
      const writer = new TransactionBoundWholesaleInventoryCommerceWriterFactory(new DrizzleInventoryRepositoryFactory()).forTransaction(transaction);
      await writer.reserveWholesale({
        executionContext: context("OWNER"),
        sourceNamespace: "marker-test",
        sourceReference: randomUUID(),
        demands: [{ productId: productA, quantity: BigInt(1), sourceLineReference: "marker-line" }],
      });
      const marker = await transaction.query(
        "select current_setting('request.inventory_internal_operation', true) as value",
      );
      expect(marker).toHaveLength(1);
      expect(["", null]).toContain(marker[0]?.value);
    });
  });

  it("records partial and final later Payments as immutable actual money", async () => {
    await receive(productA, 3);
    const created = await services("MANAGER").create.execute(createCommand({ idempotencyKey: "payment-flow-create", paymentTerms: "CREDIT_AR", payments: [] }));
    const partial = await services("MANAGER").record.execute({ orderId: created.orderId, idempotencyKey: "payment-flow-partial", method: "CASH", amount: php(700), externalReference: "receipt-700" });
    expect(partial).toMatchObject({ paymentTerms: "CREDIT_AR", paymentStatus: "PARTIALLY_PAID", paidAmount: php(700), outstandingAmount: php(300) });
    const final = await services("MANAGER").record.execute({ orderId: created.orderId, idempotencyKey: "payment-flow-final", method: "BANK_TRANSFER", amount: php(300), externalReference: "bank-300" });
    expect(final).toMatchObject({ paymentStatus: "PAID", paidAmount: php(1000), outstandingAmount: php(0) });
    const rows = await database().sql`
      select (select count(*)::int from public.payments where order_id = ${created.orderId}::uuid) as payments,
             (select count(*)::int from public.payments where order_id = ${created.orderId}::uuid and method::text in ('COD', 'CREDIT_AR')) as fake_deferred,
             (select count(*)::int from public.outbox_events where aggregate_id = ${created.orderId}::uuid and operation_namespace = 'sales.record-order-payment') as payment_events
    `;
    expect(rows[0]).toMatchObject({ payments: 2, fake_deferred: 0, payment_events: 2 });
  });

  it("serializes two competing 700-minor-unit claims so only one can win", async () => {
    await receive(productA, 2);
    const created = await services("OWNER").create.execute(createCommand({ idempotencyKey: "payment-race-create", paymentTerms: "COD", payments: [] }));
    const results = await Promise.allSettled([
      services("OWNER").record.execute({ orderId: created.orderId, idempotencyKey: "payment-race-a", method: "CASH", amount: php(700) }),
      services("OWNER").record.execute({ orderId: created.orderId, idempotencyKey: "payment-race-b", method: "CASH", amount: php(700) }),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    expect((await database().sql`select count(*)::int as count from public.payments where order_id = ${created.orderId}`)[0]?.count).toBe(1);
    expect((await database().sql`select sum(amount_minor)::bigint as paid from public.payments where order_id = ${created.orderId}`)[0]?.paid).toBe("700");
    expect((await database().sql`select count(*)::int as count from public.outbox_events where aggregate_id = ${created.orderId} and event_type = 'sales.order_payment_recorded.v1'`)[0]?.count).toBe(1);
  });

  it("collapses concurrent identical later Payment requests to one immutable row", async () => {
    await receive(productA, 2);
    const created = await services("MANAGER").create.execute(createCommand({ idempotencyKey: "same-payment-create", paymentTerms: "COD", payments: [] }));
    const command = { orderId: created.orderId, idempotencyKey: "same-payment-key", method: "GCASH" as const, amount: php(400), externalReference: "same-reference" };
    const results = await Promise.all([
      services("MANAGER").record.execute(command),
      services("MANAGER").record.execute(command),
    ]);
    expect(results[0]).toEqual(results[1]);
    expect((await database().sql`select count(*)::int as count from public.payments where order_id = ${created.orderId}`)[0]?.count).toBe(1);
    expect((await database().sql`select count(*)::int as count from public.idempotency_records where business_id = ${businessId}::uuid and operation_namespace = 'sales.record-order-payment'`)[0]?.count).toBe(1);
  });

  it("rolls back an overpay claim and keeps direct authenticated Payment insertion closed", async () => {
    await receive(productA, 2);
    const created = await services("OWNER").create.execute(createCommand({ idempotencyKey: "payment-rollback-create", paymentTerms: "COD", payments: [] }));
    await expect(services("OWNER").record.execute({ orderId: created.orderId, idempotencyKey: "payment-overpay", method: "CASH", amount: php(1001) })).rejects.toMatchObject({ code: "OVERPAYMENT_NOT_SUPPORTED" });
    expect(await database().sql`select count(*)::int as count from public.payments where order_id = ${created.orderId}`.then((rows) => rows[0]?.count)).toBe(0);
    expect(await database().sql`select count(*)::int as count from public.idempotency_records where operation_namespace = 'sales.record-order-payment' and idempotency_key = 'payment-overpay'`.then((rows) => rows[0]?.count)).toBe(0);
    const acl = await database().sql`
      select has_table_privilege('authenticated', 'public.payments', 'INSERT') as payments_insert,
             has_table_privilege('authenticated', 'public.orders', 'SELECT') as orders_select
    `;
    expect(acl).toEqual([{ payments_insert: false, orders_select: false }]);

    await expect(runtimeDatabase().sql.begin(async (client) => {
      await client.unsafe("set local role inventory_app");
      await client.unsafe("select set_config('request.jwt.claim.sub', $1, true)", [ownerActor]);
      await client.unsafe("select set_config('request.sales_internal_operation', 'sales.record-order-payment', true)");
      await client.unsafe(
        `update public.orders
            set fulfilled_at = fulfilled_at
          where id = $1::uuid and business_id = $2::uuid`,
        [created.orderId, businessId],
      );
    })).rejects.toThrow(/Wholesale order transition marker is invalid/u);
  });

  it("keeps later payment collection tenant and role scoped", async () => {
    await receive(productA, 2);
    const created = await services("MANAGER").create.execute(createCommand({ idempotencyKey: "payment-scope-create", paymentTerms: "COD", payments: [] }));
    await expect(services("CASHIER").record.execute({ orderId: created.orderId, idempotencyKey: "cashier-later-payment", method: "CASH", amount: php(100) })).rejects.toMatchObject({ code: "NOT_AUTHORIZED" });
    const foreignContext: ExecutionContext = {
      actorId: managerActor,
      businessId: asBusinessId(tenantBId),
      locationId: asLocationId(tenantBLocationId),
      membershipId: asMembershipId(tenantBId),
      role: "OWNER",
    };
    await expect(services("OWNER", foreignContext).record.execute({ orderId: created.orderId, idempotencyKey: "wrong-tenant-payment", method: "CASH", amount: php(100) })).rejects.toMatchObject({ code: "ORDER_NOT_FOUND" });
    expect((await database().sql`select count(*)::int as count from public.payments where order_id = ${created.orderId}`)[0]?.count).toBe(0);
  });
});
