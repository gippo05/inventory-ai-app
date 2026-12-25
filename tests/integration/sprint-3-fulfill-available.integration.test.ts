import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { asProductId, DrizzleCatalogRepositoryFactory, type ProductId } from "../../src/modules/catalog";
import {
  AdjustStock, DrizzleInventoryRepositoryFactory, ReceiveStock, ReserveStock,
  TransactionBoundInventoryCommerceWriterFactory,
  FULFILL_AVAILABLE_OPERATION_MARKER, type ProductDemand,
} from "../../src/modules/inventory";
import type { ExecutionContext } from "../../src/shared/primitives/execution-context";
import { asActorId, asBusinessId, asLocationId, asMembershipId } from "../../src/shared/primitives/identifiers";
import { createDatabaseConnection, createVerifiedRuntimeDatabaseConnection, type DatabaseConnection } from "../../src/shared/infrastructure/database/client";
import { DrizzleTransactionManager } from "../../src/shared/infrastructure/database/transaction-manager";

function demand(productId: ProductId, quantity: number | string): ProductDemand {
  return { productId, quantity: BigInt(quantity) };
}

const invalidExecutionRole = (): ExecutionContext["role"] => {
  // SAFETY: Deliberate forged role literal to verify runtime authorization rejects unknown roles.
  return "INVALID" as ExecutionContext["role"];
};

describe("Sprint 3B transaction-bound immediate fulfillment", () => {
  let admin: DatabaseConnection | undefined;
  let runtime: DatabaseConnection | undefined;
  let runtimeRoleName = "";

  const managerActor = asActorId(randomUUID());
  const cashierActor = asActorId(randomUUID());
  const businessId = asBusinessId(randomUUID());
  const locationId = asLocationId(randomUUID());
  const productA = asProductId(randomUUID());
  const productB = asProductId(randomUUID());
  const productC = asProductId(randomUUID());
  const productD = asProductId(randomUUID());
  let managerMembershipId = "";
  let cashierMembershipId = "";

  function database(): DatabaseConnection {
    if (!admin) throw new Error("Admin database is not initialized");
    return admin;
  }

  function runtimeDatabase(): DatabaseConnection {
    if (!runtime) throw new Error("Runtime database is not initialized");
    return runtime;
  }

  function context(role: "MANAGER" | "CASHIER" = "MANAGER"): ExecutionContext {
    return {
      actorId: role === "MANAGER" ? managerActor : cashierActor,
      businessId,
      locationId,
      membershipId: asMembershipId(
        role === "MANAGER" ? managerMembershipId : cashierMembershipId
      ),
      role,
    };
  }

  function receiveService(): ReceiveStock {
    const transactions = new DrizzleTransactionManager(runtimeDatabase());
    return new ReceiveStock(
      { getExecutionContext: () => Promise.resolve(context("MANAGER")) },
      transactions,
      new DrizzleInventoryRepositoryFactory(),
      new DrizzleCatalogRepositoryFactory(),
    );
  }

  function reserveService(): ReserveStock {
    const transactions = new DrizzleTransactionManager(runtimeDatabase());
    return new ReserveStock(
      { getExecutionContext: () => Promise.resolve(context("MANAGER")) },
      transactions,
      new DrizzleInventoryRepositoryFactory(),
      new DrizzleCatalogRepositoryFactory(),
    );
  }

  function adjustService(): AdjustStock {
    const transactions = new DrizzleTransactionManager(runtimeDatabase());
    return new AdjustStock(
      { getExecutionContext: () => Promise.resolve(context("MANAGER")) },
      transactions,
      new DrizzleInventoryRepositoryFactory(),
      new DrizzleCatalogRepositoryFactory(),
    );
  }

  async function fulfill(
    executionContext: ExecutionContext,
    demands: readonly ProductDemand[],
    idempotencyKey: string,
  ) {
    const transactions = new DrizzleTransactionManager(runtimeDatabase());
    return await transactions.withinActorTransaction(executionContext.actorId, (transaction) => {
      const writer = new TransactionBoundInventoryCommerceWriterFactory(
        new DrizzleInventoryRepositoryFactory(),
      ).forTransaction(transaction);
      return writer.fulfillAvailable({
        executionContext,
        demands,
        operationNamespace: "sales.test.physical-fulfillment",
        idempotencyKey,
      });
    });
  }

  async function cleanInventory(): Promise<void> {
    await database().sql`delete from public.stock_reservations where business_id = ${businessId}::uuid`;
    await database().sql`delete from public.outbox_events where business_id = ${businessId}::uuid`;
    await database().sql`delete from public.stock_movements where business_id = ${businessId}::uuid`;
    await database().sql`delete from public.idempotency_records where business_id = ${businessId}::uuid`;
    await database().sql`delete from public.inventory_positions where business_id = ${businessId}::uuid`;
  }

  async function seedStock(productId: ProductId, quantity: number): Promise<void> {
    await receiveService().execute({
      businessId,
      locationId,
      productId,
      quantity: BigInt(quantity),
      idempotencyKey: `seed-${productId}-${quantity}-${randomUUID()}`,
    });
  }

  beforeAll(async () => {
    admin = createDatabaseConnection(undefined, { max: 4 });
    try {
      for (const [actor, label] of [[managerActor, "manager"], [cashierActor, "cashier"]]) {
        await database().sql`
          insert into auth.users (
            id, aud, role, email, email_confirmed_at, created_at, updated_at,
            raw_app_meta_data, raw_user_meta_data
          ) values (
            ${actor}::uuid, 'authenticated', 'authenticated',
            ${`sprint-3-fulfillment-${label}-${actor}@example.test`}, now(), now(), now(),
            '{}'::jsonb, '{}'::jsonb
          )
        `;
      }
      await database().sql`
        insert into public.businesses (id, name, created_by)
        values (${businessId}::uuid, 'Sprint 3 Fulfillment', ${managerActor}::uuid)
      `;
      await database().sql`
        insert into public.business_memberships (business_id, user_id, role, is_active)
        values
          (${businessId}::uuid, ${managerActor}::uuid, 'MANAGER', true),
          (${businessId}::uuid, ${cashierActor}::uuid, 'CASHIER', true)
      `;
      await database().sql`
        insert into public.locations (id, business_id, name, is_active)
        values (${locationId}::uuid, ${businessId}::uuid, 'Sprint 3 Location', true)
      `;
      await database().sql.begin(async (client) => {
        await client.unsafe("select set_config('request.jwt.claim.sub', $1, true)", [managerActor]);
        for (const [productId, suffix] of [[productA, "A"], [productB, "B"], [productC, "C"], [productD, "D"]]) {
          await client.unsafe(
            `insert into public.products (id, business_id, sku, sku_normalized, name, category, status)
             values ($1::uuid, $2::uuid, $3, $4, $5, 'Test', 'ACTIVE')`,
            [productId, businessId, `FULFILL-${suffix}`, `fulfill-${suffix.toLowerCase()}`, `Fulfillment ${suffix}`],
          );
        }
      });
      const memberships = await database().sql`
        select user_id::text, id::text from public.business_memberships
        where business_id = ${businessId}::uuid
      `;
      managerMembershipId = String(memberships.find((row) => row.user_id === managerActor)?.id ?? "");
      cashierMembershipId = String(memberships.find((row) => row.user_id === cashierActor)?.id ?? "");

      runtimeRoleName = `sprint_3_fulfillment_runtime_${randomUUID().replaceAll("-", "")}`;
      const password = randomUUID();
      await database().sql.unsafe(
        `create role ${runtimeRoleName} login nosuperuser nocreatedb nocreaterole noinherit noreplication nobypassrls password '${password}'`,
      );
      await database().sql.unsafe(`grant inventory_app to ${runtimeRoleName} with inherit false, set true`);
      runtime = await createVerifiedRuntimeDatabaseConnection(
        `postgresql://${runtimeRoleName}:${password}@127.0.0.1:54322/postgres`,
        { max: 12 },
      );
    } catch (error) {
      await runtime?.close();
      runtime = undefined;
      if (runtimeRoleName) await database().sql.unsafe(`drop role if exists ${runtimeRoleName}`);
      await database().sql`delete from public.businesses where id = ${businessId}::uuid`;
      await database().sql`delete from auth.users where id in (${managerActor}::uuid, ${cashierActor}::uuid)`;
      await database().close();
      admin = undefined;
      throw error;
    }
  });

  afterAll(async () => {
    await runtime?.close();
    runtime = undefined;
    if (!admin) return;
    await cleanInventory();
    await database().sql`delete from public.businesses where id = ${businessId}::uuid`;
    await database().sql`delete from auth.users where id in (${managerActor}::uuid, ${cashierActor}::uuid)`;
    if (runtimeRoleName) await database().sql.unsafe(`drop role if exists ${runtimeRoleName}`);
    await database().close();
    admin = undefined;
  });

  it("allows exactly one concurrent fulfillment of the last Available unit", async () => {
    await cleanInventory();
    await seedStock(productA, 1);
    const outcomes = await Promise.allSettled([
      fulfill(context(), [demand(productA, 1)], "last-unit-a"),
      fulfill(context(), [demand(productA, 1)], "last-unit-b"),
    ]);
    expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.find((outcome) => outcome.status === "rejected")?.reason).toMatchObject({ code: "INSUFFICIENT_AVAILABLE" });
    const state = await database().sql`
      select on_hand_quantity, reserved_quantity, on_hand_quantity - reserved_quantity as available
      from public.inventory_positions where business_id = ${businessId}::uuid and product_id = ${productA}::uuid
    `;
    expect(state).toEqual([{ on_hand_quantity: "0", reserved_quantity: "0", available: "0" }]);
    const movements = await database().sql`
      select movement_type::text, quantity_delta, inventory_position_id, product_id, location_id
      from public.stock_movements where business_id = ${businessId}::uuid and product_id = ${productA}::uuid
    `;
    expect(movements).toHaveLength(2);
    expect(movements.filter((row) => row.movement_type === "SALE_FULFILLMENT")).toHaveLength(1);
    expect(movements.find((row) => row.movement_type === "SALE_FULFILLMENT")).toMatchObject({ quantity_delta: "-1", product_id: productA, location_id: locationId });
  });

  it("protects Reserved stock from immediate fulfillment", async () => {
    await cleanInventory();
    await seedStock(productA, 10);
    await reserveService().execute({
      businessId, locationId, productId: productA,
      quantity: BigInt(8),
      sourceNamespace: "sprint-3-test",
      sourceReference: "reserved-protection", sourceLineReference: null,
      idempotencyKey: "reserved-protection-reserve",
    });
    await expect(fulfill(context(), [demand(productA, 3)], "reserved-protection-fulfill"))
      .rejects.toMatchObject({ code: "INSUFFICIENT_AVAILABLE" });
    const state = await database().sql`
      select on_hand_quantity, reserved_quantity from public.inventory_positions
      where business_id = ${businessId}::uuid and product_id = ${productA}::uuid
    `;
    expect(state).toEqual([{ on_hand_quantity: "10", reserved_quantity: "8" }]);
    const movements = await database().sql`
      select count(*)::int as count from public.stock_movements
      where business_id = ${businessId}::uuid and product_id = ${productA}::uuid and movement_type::text = 'SALE_FULFILLMENT'
    `;
    expect(movements).toEqual([{ count: 0 }]);
  });

  it("keeps invariants valid when reservation competes with fulfillment", async () => {
    await cleanInventory();
    await seedStock(productA, 1);
    const outcomes = await Promise.allSettled([
      reserveService().execute({
        businessId, locationId, productId: productA, quantity: BigInt(1),
        sourceNamespace: "sprint-3-test", sourceReference: "reserve-race", sourceLineReference: null,
        idempotencyKey: "reserve-race",
      }),
      fulfill(context(), [demand(productA, 1)], "reserve-race-fulfill"),
    ]);
    expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
    const state = await database().sql`
      select on_hand_quantity, reserved_quantity, on_hand_quantity - reserved_quantity as available
      from public.inventory_positions where business_id = ${businessId}::uuid and product_id = ${productA}::uuid
    `;
    expect(state).toHaveLength(1);
    const position = state[0]!;
    expect(BigInt(String(position.reserved_quantity))).toBeLessThanOrEqual(BigInt(String(position.on_hand_quantity)));
    expect(BigInt(String(position.available))).toBeGreaterThanOrEqual(BigInt(0));
  });

  it("keeps invariants valid when AdjustLoss competes with fulfillment", async () => {
    await cleanInventory();
    await seedStock(productA, 1);
    const outcomes = await Promise.allSettled([
      adjustService().execute({ businessId, locationId, productId: productA, quantityDelta: BigInt(-1), idempotencyKey: "loss-race" }),
      fulfill(context(), [demand(productA, 1)], "loss-race-fulfill"),
    ]);
    expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
    const state = await database().sql`
      select on_hand_quantity, reserved_quantity, on_hand_quantity - reserved_quantity as available
      from public.inventory_positions where business_id = ${businessId}::uuid and product_id = ${productA}::uuid
    `;
    expect(state).toHaveLength(1);
    const position = state[0]!;
    expect(BigInt(String(position.reserved_quantity))).toBeLessThanOrEqual(BigInt(String(position.on_hand_quantity)));
    expect(BigInt(String(position.available))).toBeGreaterThanOrEqual(BigInt(0));
  });

  it("fulfills multiple Product demands atomically when one demand is insufficient", async () => {
    await cleanInventory();
    await Promise.all([seedStock(productA, 5), seedStock(productB, 5), seedStock(productC, 5)]);
    await expect(fulfill(context(), [demand(productA, 2), demand(productB, 4), demand(productC, 6)], "atomic-failure"))
      .rejects.toMatchObject({ code: "INSUFFICIENT_AVAILABLE" });
    const state = await database().sql`
      select product_id, on_hand_quantity, reserved_quantity
      from public.inventory_positions where business_id = ${businessId}::uuid
      order by product_id
    `;
    expect(state).toEqual([
      { product_id: productA, on_hand_quantity: "5", reserved_quantity: "0" },
      { product_id: productB, on_hand_quantity: "5", reserved_quantity: "0" },
      { product_id: productC, on_hand_quantity: "5", reserved_quantity: "0" },
    ].toSorted((left, right) => left.product_id.localeCompare(right.product_id)));
    const movements = await database().sql`
      select count(*)::int as count from public.stock_movements
      where business_id = ${businessId}::uuid and movement_type::text = 'SALE_FULFILLMENT'
    `;
    expect(movements).toEqual([{ count: 0 }]);
  });

  it("locks overlapping reverse-declared demand in Product-ID order without a preventable deadlock", async () => {
    await cleanInventory();
    await Promise.all([seedStock(productA, 3), seedStock(productB, 3)]);
    await Promise.all([
      fulfill(context(), [demand(productA, 1), demand(productB, 1)], "reverse-order-a"),
      fulfill(context(), [demand(productB, 1), demand(productA, 1)], "reverse-order-b"),
    ]);
    const state = await database().sql`
      select product_id, on_hand_quantity, reserved_quantity
      from public.inventory_positions where business_id = ${businessId}::uuid order by product_id
    `;
    expect(state).toEqual([
      { product_id: productA, on_hand_quantity: "1", reserved_quantity: "0" },
      { product_id: productB, on_hand_quantity: "1", reserved_quantity: "0" },
    ].toSorted((left, right) => left.product_id.localeCompare(right.product_id)));
  });

  it("rolls back position changes if movement persistence fails and keeps exact linkage", async () => {
    await cleanInventory();
    await seedStock(productD, 2);
    await fulfill(context(), [demand(productD, 1)], "rollback-key");
    await expect(fulfill(context(), [demand(productD, 1)], "rollback-key"))
      .rejects.toMatchObject({ code: "PERSISTENCE_FAILED" });
    const state = await database().sql`
      select on_hand_quantity, reserved_quantity from public.inventory_positions
      where business_id = ${businessId}::uuid and product_id = ${productD}::uuid
    `;
    expect(state).toEqual([{ on_hand_quantity: "1", reserved_quantity: "0" }]);
    const linkage = await database().sql`
      select count(*)::int as count
      from public.stock_movements movement
      join public.inventory_positions position on position.id = movement.inventory_position_id
        and position.business_id = movement.business_id
        and position.product_id = movement.product_id
        and position.location_id = movement.location_id
      where movement.business_id = ${businessId}::uuid
        and movement.product_id = ${productD}::uuid
        and movement.movement_type::text = 'SALE_FULFILLMENT'
    `;
    expect(linkage).toEqual([{ count: 1 }]);
  });

  it("allows PROCESS_SALES Cashier context but rejects non-sales roles and leaves the marker transaction-local", async () => {
    await cleanInventory();
    await seedStock(productA, 1);
    await seedStock(productB, 1);
    await expect(fulfill({ ...context("MANAGER"), role: invalidExecutionRole() }, [demand(productA, 1)], "invalid-role"))
      .rejects.toMatchObject({ code: "NOT_AUTHORIZED" });
    await expect(fulfill(context("CASHIER"), [demand(productA, 1)], "cashier-fulfillment"))
      .resolves.toHaveLength(1);
    await expect(fulfill({ ...context("MANAGER"), role: "MANAGER" }, [demand(productA, 1)], "manager-after-cashier"))
      .rejects.toMatchObject({ code: "INSUFFICIENT_AVAILABLE" });
    await new DrizzleTransactionManager(runtimeDatabase()).withinActorTransaction(cashierActor, async (transaction) => {
      const writer = new TransactionBoundInventoryCommerceWriterFactory(
        new DrizzleInventoryRepositoryFactory(),
      ).forTransaction(transaction);
      await writer.fulfillAvailable({
        executionContext: context("CASHIER"),
        demands: [demand(productB, 1)],
        operationNamespace: "sales.test.physical-fulfillment",
        idempotencyKey: "cashier-same-transaction",
      });

      const marker = await transaction.query(
        "select current_setting($1, true) as value",
        ["request.inventory_internal_operation"],
      );
      expect(marker).toHaveLength(1);
      expect(marker[0]?.value).not.toBe(FULFILL_AVAILABLE_OPERATION_MARKER);

      const protectedUpdate = await transaction.query(
        `update public.inventory_positions
            set on_hand_quantity = on_hand_quantity
          where business_id = $1::uuid
            and product_id = $2::uuid
          returning id`,
        [businessId, productB],
      );
      expect(protectedUpdate).toHaveLength(0);
    });
    const state = await database().sql`
      select on_hand_quantity, reserved_quantity from public.inventory_positions
      where business_id = ${businessId}::uuid and product_id = ${productB}::uuid
    `;
    expect(state).toEqual([{ on_hand_quantity: "0", reserved_quantity: "0" }]);
  });
});
