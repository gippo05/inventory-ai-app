import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  AdjustStock,
  ConsumeStock,
  DrizzleInventoryRepositoryFactory,
  ReceiveStock,
  ReserveStock,
  StockReservationError,
  type AdjustStockCommand,
  type ConsumeStockCommand,
  type ReceiveStockCommand,
  type ReserveStockCommand,
  type StockReservationId,
} from "../../src/modules/inventory";
import { DrizzleCatalogRepositoryFactory, asProductId, type ProductId } from "../../src/modules/catalog";
import { asActorId, asBusinessId, asLocationId, asMembershipId } from "../../src/shared/primitives/identifiers";
import type { ExecutionContext } from "../../src/shared/primitives/execution-context";
import { createDatabaseConnection, createVerifiedRuntimeDatabaseConnection, type DatabaseConnection } from "../../src/shared/infrastructure/database/client";
import { DrizzleTransactionManager } from "../../src/shared/infrastructure/database/transaction-manager";

function compareBigInt(left: bigint, right: bigint): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

describe("Sprint 2 inventory concurrency and reliability", () => {
  let admin: DatabaseConnection | undefined;
  let runtime: DatabaseConnection | undefined;
  let runtimeRoleName = "";

  const actorId = asActorId(randomUUID());
  const businessId = asBusinessId(randomUUID());
  const locationId = asLocationId(randomUUID());
  const receiveProductId = asProductId(randomUUID());
  const adjustProductId = asProductId(randomUUID());
  const reserveProductId = asProductId(randomUUID());
  const consumeProductId = asProductId(randomUUID());
  let membershipId = "";

  function database(): DatabaseConnection {
    if (!admin) throw new Error("Admin database is not initialized");
    return admin;
  }

  function managerContext(productId: string): ExecutionContext {
    void productId;
    return {
      actorId,
      businessId,
      locationId,
      membershipId: asMembershipId(membershipId),
      role: "MANAGER",
    };
  }

  function services(productId: string) {
    if (!runtime) throw new Error("Runtime database is not initialized");
    const transactions = new DrizzleTransactionManager(runtime);
    const contexts = { getExecutionContext: () => Promise.resolve(managerContext(productId)) };
    return {
      receive: new ReceiveStock(contexts, transactions, new DrizzleInventoryRepositoryFactory(), new DrizzleCatalogRepositoryFactory()),
      adjust: new AdjustStock(contexts, transactions, new DrizzleInventoryRepositoryFactory(), new DrizzleCatalogRepositoryFactory()),
      reserve: new ReserveStock(contexts, transactions, new DrizzleInventoryRepositoryFactory(), new DrizzleCatalogRepositoryFactory()),
      consume: new ConsumeStock(contexts, transactions, new DrizzleInventoryRepositoryFactory()),
    };
  }

  function receiveCommand(productId: ProductId, idempotencyKey: string, quantity: bigint): ReceiveStockCommand {
    return { businessId, locationId, productId, quantity, idempotencyKey };
  }

  function adjustCommand(productId: ProductId, idempotencyKey: string, quantityDelta: bigint): AdjustStockCommand {
    return { businessId, locationId, productId, quantityDelta, idempotencyKey };
  }

  function reserveCommand(productId: ProductId, idempotencyKey: string, sourceReference: string, quantity: bigint): ReserveStockCommand {
    return {
      businessId,
      locationId,
      productId,
      quantity,
      sourceNamespace: "concurrency-provider",
      sourceReference,
      sourceLineReference: null,
      idempotencyKey,
    };
  }

  function consumeCommand(reservationId: StockReservationId, idempotencyKey: string): ConsumeStockCommand {
    return { businessId, locationId, reservationId, idempotencyKey };
  }

  async function cleanupBusiness(): Promise<void> {
    await database().sql`delete from public.stock_reservations where business_id = ${businessId}::uuid`;
    await database().sql`delete from public.outbox_events where business_id = ${businessId}::uuid`;
    await database().sql`delete from public.stock_movements where business_id = ${businessId}::uuid`;
    await database().sql`delete from public.idempotency_records where business_id = ${businessId}::uuid`;
    await database().sql`delete from public.inventory_positions where business_id = ${businessId}::uuid`;
    await database().sql`delete from public.businesses where id = ${businessId}::uuid`;
    await database().sql`delete from auth.users where id = ${actorId}::uuid`;
  }

  beforeAll(async () => {
    admin = createDatabaseConnection(undefined, { max: 5 });
    try {
      for (const [id, label] of [[actorId, "manager"]]) {
        await database().sql`
          insert into auth.users (
            id, aud, role, email, email_confirmed_at, created_at, updated_at,
            raw_app_meta_data, raw_user_meta_data
          ) values (
            ${id}::uuid, 'authenticated', 'authenticated',
            ${`inventory-concurrency-${label}-${id}@example.test`}, now(), now(), now(),
            '{}'::jsonb, '{}'::jsonb
          )
        `;
      }
      await database().sql`
        insert into public.businesses (id, name, created_by)
        values (${businessId}::uuid, 'Inventory Concurrency Business', ${actorId}::uuid)
      `;
      await database().sql`
        insert into public.business_memberships (business_id, user_id, role, is_active)
        values (${businessId}::uuid, ${actorId}::uuid, 'MANAGER', true)
      `;
      await database().sql`
        insert into public.locations (id, business_id, name, is_active)
        values (${locationId}::uuid, ${businessId}::uuid, 'Concurrency Location', true)
      `;
      await database().sql.begin(async (client) => {
        await client.unsafe("select set_config('request.jwt.claim.sub', $1, true)", [actorId]);
        await client.unsafe(
          `insert into public.products (id, business_id, sku, sku_normalized, name, category, status)
           values
             ($1::uuid, $5::uuid, 'CONCURRENT-RECEIVE', 'concurrent-receive', 'Concurrent Receive Product', 'Test', 'ACTIVE'),
             ($2::uuid, $5::uuid, 'CONCURRENT-ADJUST', 'concurrent-adjust', 'Concurrent Adjust Product', 'Test', 'ACTIVE'),
             ($3::uuid, $5::uuid, 'CONCURRENT-RESERVE', 'concurrent-reserve', 'Concurrent Reserve Product', 'Test', 'ACTIVE'),
             ($4::uuid, $5::uuid, 'CONCURRENT-CONSUME', 'concurrent-consume', 'Concurrent Consume Product', 'Test', 'ACTIVE')`,
          [receiveProductId, adjustProductId, reserveProductId, consumeProductId, businessId],
        );
      });
      const membership = await database().sql`
        select id from public.business_memberships
        where business_id = ${businessId}::uuid and user_id = ${actorId}::uuid
      `;
      membershipId = String(membership[0]?.id ?? "");

      runtimeRoleName = `inventory_concurrency_runtime_${randomUUID().replaceAll("-", "")}`;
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
      runtime = undefined;
      if (runtimeRoleName) await database().sql.unsafe(`drop role if exists ${runtimeRoleName}`);
      await cleanupBusiness();
      await database().close();
      admin = undefined;
      throw error;
    }
  });

  afterAll(async () => {
    await runtime?.close();
    runtime = undefined;
    if (!admin) return;
    await cleanupBusiness();
    if (runtimeRoleName) await database().sql.unsafe(`drop role if exists ${runtimeRoleName}`);
    await database().close();
    admin = undefined;
  });

  it("serializes concurrent receives and preserves both committed movements", async () => {
    const { receive } = services(receiveProductId);
    const results = await Promise.all([
      receive.execute(receiveCommand(receiveProductId, "receive-a", BigInt(5))),
      receive.execute(receiveCommand(receiveProductId, "receive-b", BigInt(7))),
    ]);

    expect(results.map((result) => result.onHandQuantity).toSorted(compareBigInt)).toEqual([BigInt(5), BigInt(12)]);
    const state = await database().sql`
      select on_hand_quantity, reserved_quantity from public.inventory_positions
      where business_id = ${businessId}::uuid and product_id = ${receiveProductId}::uuid and location_id = ${locationId}::uuid
    `;
    const movements = await database().sql`
      select count(*)::int as count from public.stock_movements
      where business_id = ${businessId}::uuid and product_id = ${receiveProductId}::uuid
    `;
    expect(state).toEqual([{ on_hand_quantity: "12", reserved_quantity: "0" }]);
    expect(movements).toEqual([{ count: 2 }]);
  });

  it("replays concurrent same-key receives without duplicating physical stock", async () => {
    const { receive } = services(receiveProductId);
    const results = await Promise.all([
      receive.execute(receiveCommand(receiveProductId, "receive-same-key", BigInt(3))),
      receive.execute(receiveCommand(receiveProductId, "receive-same-key", BigInt(3))),
    ]);

    expect(results[0]).toEqual(results[1]);
    const movements = await database().sql`
      select count(*)::int as count from public.stock_movements
      where business_id = ${businessId}::uuid and product_id = ${receiveProductId}::uuid
        and idempotency_key = 'receive-same-key'
    `;
    expect(movements).toEqual([{ count: 1 }]);
  });

  it("serializes concurrent gains and losses without a lost update", async () => {
    const { receive, adjust } = services(adjustProductId);
    await receive.execute(receiveCommand(adjustProductId, "adjust-seed", BigInt(10)));
    const results = await Promise.all([
      adjust.execute(adjustCommand(adjustProductId, "adjust-gain", BigInt(6))),
      adjust.execute(adjustCommand(adjustProductId, "adjust-loss", BigInt(-4))),
    ]);

    const intermediateQuantities = results.map((result) => result.onHandQuantity);
    expect(intermediateQuantities).toContain(BigInt(12));
    const allowedIntermediateQuantities = new Set([BigInt(6), BigInt(12), BigInt(16)]);
    expect(intermediateQuantities.every((value) => allowedIntermediateQuantities.has(value))).toBe(true);
    const state = await database().sql`
      select on_hand_quantity, reserved_quantity from public.inventory_positions
      where business_id = ${businessId}::uuid and product_id = ${adjustProductId}::uuid and location_id = ${locationId}::uuid
    `;
    expect(state).toEqual([{ on_hand_quantity: "12", reserved_quantity: "0" }]);
  });

  it("serializes competing reservations so Available cannot go negative", async () => {
    const { receive, reserve } = services(reserveProductId);
    await receive.execute(receiveCommand(reserveProductId, "reserve-seed", BigInt(10)));
    const results = await Promise.allSettled([
      reserve.execute(reserveCommand(reserveProductId, "reserve-a", "source-a", BigInt(7))),
      reserve.execute(reserveCommand(reserveProductId, "reserve-b", "source-b", BigInt(7))),
    ]);

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((result) => result.status === "rejected");
    expect(rejected).toMatchObject({ status: "rejected", reason: new StockReservationError("VALIDATION_FAILED") });
    const state = await database().sql`
      select on_hand_quantity, reserved_quantity from public.inventory_positions
      where business_id = ${businessId}::uuid and product_id = ${reserveProductId}::uuid and location_id = ${locationId}::uuid
    `;
    expect(state).toEqual([{ on_hand_quantity: "10", reserved_quantity: "7" }]);
  });

  it("consumes a reservation once when concurrent shipment confirmations race", async () => {
    const { receive, reserve, consume } = services(consumeProductId);
    await receive.execute(receiveCommand(consumeProductId, "consume-seed", BigInt(10)));
    const reservation = await reserve.execute(reserveCommand(consumeProductId, "consume-reserve", "consume-source", BigInt(6)));
    const results = await Promise.all([
      consume.execute(consumeCommand(reservation.reservationId, "consume-a")),
      consume.execute(consumeCommand(reservation.reservationId, "consume-b")),
    ]);

    expect(results[0]?.status).toBe("CONSUMED");
    expect(results[1]?.status).toBe("CONSUMED");
    expect(results[0]?.stockMovementId).toBe(results[1]?.stockMovementId);
    const state = await database().sql`
      select on_hand_quantity, reserved_quantity from public.inventory_positions
      where business_id = ${businessId}::uuid and product_id = ${consumeProductId}::uuid and location_id = ${locationId}::uuid
    `;
    const movements = await database().sql`
      select count(*)::int as count from public.stock_movements
      where business_id = ${businessId}::uuid and product_id = ${consumeProductId}::uuid and movement_type = 'SALE_SHIPMENT'
    `;
    expect(state).toEqual([{ on_hand_quantity: "4", reserved_quantity: "0" }]);
    expect(movements).toEqual([{ count: 1 }]);
  });
});
