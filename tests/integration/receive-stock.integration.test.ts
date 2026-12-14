import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TransactionSql } from "postgres";

import {
  type ReceiveStockCommand,
  type AdjustStockCommand,
  type ConsumeStockCommand,
  type ReleaseStockCommand,
  type ReserveStockCommand,
  type ReserveBundleCommand,
  type StockReservationResult,
  AdjustStock,
  ConsumeStock,
  DrizzleInventoryRepositoryFactory,
  ReleaseStock,
  ReceiveStock,
  ReceiveStockError,
  ReserveStock,
  ReserveBundleStock,
  InventoryQueryError,
  InventoryQueryService,
} from "../../src/modules/inventory";
import { DrizzleCatalogRepositoryFactory } from "../../src/modules/catalog";
import { asActorId, asBusinessId, asLocationId, asMembershipId } from "../../src/shared/primitives/identifiers";
import type { ExecutionContext } from "../../src/shared/primitives/execution-context";
import type { TransactionContext, TransactionManager } from "../../src/shared/primitives/transaction";
import {
  createDatabaseConnection,
  createVerifiedRuntimeDatabaseConnection,
  type DatabaseConnection,
} from "../../src/shared/infrastructure/database/client";
import { DrizzleTransactionManager } from "../../src/shared/infrastructure/database/transaction-manager";

type QueryClient = TransactionSql;

class RollbackObservation<T> extends Error {
  constructor(readonly value: T) {
    super("rollback observation");
  }
}

describe("ReceiveStock PostgreSQL transaction", () => {
  let admin: DatabaseConnection | undefined;
  let runtime: DatabaseConnection | undefined;
  let runtimeRoleName = "";

  const ownerActor = asActorId(randomUUID());
  const managerActor = asActorId(randomUUID());
  const cashierActor = asActorId(randomUUID());
  const businessId = asBusinessId(randomUUID());
  const locationId = asLocationId(randomUUID());
  const productId = randomUUID();
  const componentProductId = randomUUID();
  const bundleId = randomUUID();
  let managerMembershipId = "";

  function database(): DatabaseConnection {
    if (!admin) throw new Error("Admin database is not initialized");
    return admin;
  }

  function runtimeDatabase(): DatabaseConnection {
    if (!runtime) throw new Error("Runtime database is not initialized");
    return runtime;
  }

  async function asFixtureActor<T>(actorId: string, work: (client: QueryClient) => Promise<T>): Promise<T> {
    return database().sql.begin(async (client) => {
      await client.unsafe("select set_config('request.jwt.claim.sub', $1, true)", [actorId]);
      return work(client);
    }) as Promise<T>;
  }

  async function observeRolledBackTransaction<T>(
    actorId: typeof managerActor,
    context: ExecutionContext,
    work: (
      client: QueryClient,
      service: ReceiveStock,
      adjustStock: AdjustStock,
      reserveStock: ReserveStock,
      releaseStock: ReleaseStock,
      consumeStock: ConsumeStock,
      reserveBundleStock: ReserveBundleStock,
      queries: InventoryQueryService,
    ) => Promise<T>,
  ): Promise<T> {
    try {
      await runtimeDatabase().sql.begin(async (client) => {
        await client.unsafe("set local role inventory_app");
        await client.unsafe("select set_config('request.jwt.claim.sub', $1, true)", [actorId]);
        const driver = Object.assign(client, { options: runtimeDatabase().sql.options });
        const transactionContext: TransactionContext = {
          kind: "transaction",
          driver,
          query: async (statement, parameters) =>
            client.unsafe(statement, (parameters ? [...parameters] : []) as never[])
              .then((rows) => rows as readonly Record<string, unknown>[]),
        };
        const transactions: TransactionManager = {
          withinTransaction: async (transactionWork) => transactionWork(transactionContext),
          withinActorTransaction: async (_scopedActor, transactionWork) => transactionWork(transactionContext),
        };
        const service = new ReceiveStock(
          { getExecutionContext: async () => context },
          transactions,
          { forTransaction: () => new DrizzleInventoryRepositoryFactory().forTransaction(transactionContext) },
          { forTransaction: () => new DrizzleCatalogRepositoryFactory().forTransaction(transactionContext) },
        );
        const adjustStock = new AdjustStock(
          { getExecutionContext: async () => context },
          transactions,
          { forTransaction: () => new DrizzleInventoryRepositoryFactory().forTransaction(transactionContext) },
          { forTransaction: () => new DrizzleCatalogRepositoryFactory().forTransaction(transactionContext) },
        );
        const reserveStock = new ReserveStock(
          { getExecutionContext: async () => context },
          transactions,
          { forTransaction: () => new DrizzleInventoryRepositoryFactory().forTransaction(transactionContext) },
          { forTransaction: () => new DrizzleCatalogRepositoryFactory().forTransaction(transactionContext) },
        );
        const releaseStock = new ReleaseStock(
          { getExecutionContext: async () => context },
          transactions,
          { forTransaction: () => new DrizzleInventoryRepositoryFactory().forTransaction(transactionContext) },
        );
        const consumeStock = new ConsumeStock(
          { getExecutionContext: async () => context },
          transactions,
          { forTransaction: () => new DrizzleInventoryRepositoryFactory().forTransaction(transactionContext) },
        );
        const reserveBundleStock = new ReserveBundleStock(
          { getExecutionContext: async () => context },
          transactions,
          { forTransaction: () => new DrizzleInventoryRepositoryFactory().forTransaction(transactionContext) },
          { forTransaction: () => new DrizzleCatalogRepositoryFactory().forTransaction(transactionContext) },
        );
        const queries = new InventoryQueryService(
          { getExecutionContext: async () => context },
          transactions,
          { forTransaction: () => new DrizzleInventoryRepositoryFactory().forTransaction(transactionContext) },
        );
        const value = await work(client, service, adjustStock, reserveStock, releaseStock, consumeStock, reserveBundleStock, queries);
        throw new RollbackObservation(value);
      });
    } catch (error) {
      if (error instanceof RollbackObservation) return error.value;
      throw error;
    }
    throw new Error("Rollback observation did not terminate the transaction");
  }

  function managerContext(): ExecutionContext {
    return {
      actorId: managerActor,
      businessId,
      locationId,
      membershipId: asMembershipId(managerMembershipId),
      role: "MANAGER",
    };
  }

  function command(idempotencyKey: string, quantity = BigInt(10)): ReceiveStockCommand {
    return {
      businessId,
      locationId,
      productId: productId as never,
      quantity,
      idempotencyKey,
    };
  }

  function adjustCommand(idempotencyKey: string, quantityDelta = BigInt(10)): AdjustStockCommand {
    return {
      businessId,
      locationId,
      productId: productId as never,
      quantityDelta,
      idempotencyKey,
    };
  }

  function reserveCommand(idempotencyKey: string, quantity = BigInt(6), sourceLineReference: string | null = "line-1"): ReserveStockCommand {
    return {
      businessId,
      locationId,
      productId: productId as never,
      quantity,
      sourceNamespace: "provider-x",
      sourceReference: "source-1",
      sourceLineReference,
      idempotencyKey,
    };
  }

  function releaseCommand(idempotencyKey: string, reservationId: StockReservationResult["reservationId"]): ReleaseStockCommand {
    return { businessId, locationId, reservationId, idempotencyKey };
  }

  function consumeCommand(idempotencyKey: string, reservationId: StockReservationResult["reservationId"]): ConsumeStockCommand {
    return { businessId, locationId, reservationId, idempotencyKey };
  }

  function reserveBundleCommand(idempotencyKey: string, quantity = BigInt(2)): ReserveBundleCommand {
    return {
      businessId,
      locationId,
      bundleId: bundleId as never,
      quantity,
      sourceNamespace: "provider-x",
      sourceReference: "bundle-source-1",
      sourceLineReference: "bundle-line-1",
      idempotencyKey,
    };
  }

  beforeAll(async () => {
    admin = createDatabaseConnection(undefined, { max: 5 });
    try {
      const shape = await database().sql`
        select to_regclass('public.inventory_positions') as positions,
               to_regclass('public.stock_movements') as movements,
               to_regclass('public.idempotency_records') as idempotency,
               to_regclass('public.outbox_events') as outbox
      `;
      if (Object.values(shape[0] ?? {}).some((value) => !value)) {
        throw new Error("ReceiveStock migration is not applied. Run supabase migration up --local first.");
      }

      for (const [actor, label] of [
        [ownerActor, "owner"],
        [managerActor, "manager"],
        [cashierActor, "cashier"],
      ]) {
        await database().sql`
          insert into auth.users (
            id, aud, role, email, email_confirmed_at, created_at, updated_at,
            raw_app_meta_data, raw_user_meta_data
          ) values (
            ${actor}::uuid, 'authenticated', 'authenticated',
            ${`receive-stock-${label}-${actor}@example.test`}, now(), now(), now(),
            '{}'::jsonb, '{}'::jsonb
          )
        `;
      }
      await database().sql`
        insert into public.businesses (id, name, created_by)
        values (${businessId}::uuid, 'Receive Stock Business', ${ownerActor}::uuid)
      `;
      await asFixtureActor(ownerActor, async (client) => {
        await client.unsafe(
          `insert into public.business_memberships (business_id, user_id, role, is_active)
           values ($1::uuid, $2::uuid, 'OWNER', true),
                  ($1::uuid, $3::uuid, 'MANAGER', true),
                  ($1::uuid, $4::uuid, 'CASHIER', true)`,
          [businessId, ownerActor, managerActor, cashierActor],
        );
        await client.unsafe(
          `insert into public.locations (id, business_id, name, is_active)
           values ($1::uuid, $2::uuid, 'Primary Location', true)`,
          [locationId, businessId],
        );
      });
      await asFixtureActor(managerActor, async (client) => {
        await client.unsafe(
          `insert into public.products (id, business_id, sku, sku_normalized, name, category, status)
           values ($1::uuid, $2::uuid, 'RECEIVE-1', 'receive-1', 'Receive Product', 'General', 'ACTIVE'),
                  ($3::uuid, $2::uuid, 'RECEIVE-2', 'receive-2', 'Component Product', 'General', 'ACTIVE')`,
          [productId, businessId, componentProductId],
        );
        await client.unsafe(
          `insert into public.bundles (id, business_id, sku, sku_normalized, name, status)
           values ($1::uuid, $2::uuid, 'BUNDLE-1', 'bundle-1', 'Test Bundle', 'ACTIVE')`,
          [bundleId, businessId],
        );
        await client.unsafe(
          `insert into public.bundle_components (business_id, bundle_id, product_id, required_quantity)
           values ($1::uuid, $2::uuid, $3::uuid, 2),
                  ($1::uuid, $2::uuid, $4::uuid, 1)`,
          [businessId, bundleId, productId, componentProductId],
        );
      });

      const membership = await database().sql`
        select id from public.business_memberships
        where business_id = ${businessId}::uuid and user_id = ${managerActor}::uuid
      `;
      managerMembershipId = String(membership[0]?.id ?? "");

      runtimeRoleName = `receive_stock_runtime_${randomUUID().replaceAll("-", "")}`;
      const password = randomUUID();
      await database().sql.unsafe(
        `create role ${runtimeRoleName} login nosuperuser nocreatedb nocreaterole noinherit noreplication nobypassrls password '${password}'`,
      );
      await database().sql.unsafe(`grant inventory_app to ${runtimeRoleName} with inherit false, set true`);
      runtime = await createVerifiedRuntimeDatabaseConnection(
        `postgresql://${runtimeRoleName}:${password}@127.0.0.1:54322/postgres`,
        { max: 5 },
      );
    } catch (error) {
      await runtime?.close();
      runtime = undefined;
      if (runtimeRoleName) await database().sql.unsafe(`drop role if exists ${runtimeRoleName}`);
      await database().sql`delete from public.businesses where id = ${businessId}::uuid`;
      await database().sql`delete from auth.users where id in (${ownerActor}::uuid, ${managerActor}::uuid, ${cashierActor}::uuid)`;
      await database().close();
      admin = undefined;
      throw error;
    }
  });

  afterAll(async () => {
    await runtime?.close();
    runtime = undefined;
    if (!admin) return;
    await database().sql`delete from public.businesses where id = ${businessId}::uuid`;
    await database().sql`delete from auth.users where id in (${ownerActor}::uuid, ${managerActor}::uuid, ${cashierActor}::uuid)`;
    if (runtimeRoleName) await database().sql.unsafe(`drop role if exists ${runtimeRoleName}`);
    await database().close();
    admin = undefined;
  });

  it("applies the domain transition and pairs movement, outbox, and idempotency in one transaction", async () => {
    const result = await observeRolledBackTransaction(managerActor, managerContext(), async (client, service) => {
      const first = await service.execute(command("receive-success"));
      const duplicate = await service.execute(command("receive-success"));
      expect(duplicate).toEqual(first);
      const marker = await client.unsafe(
        "select current_setting('request.inventory_internal_operation', true) as value",
      );
      expect(marker).toEqual([{ value: "" }]);

      const positions = await client.unsafe(
        `select on_hand_quantity, reserved_quantity
           from public.inventory_positions
          where business_id = $1::uuid and product_id = $2::uuid and location_id = $3::uuid`,
        [businessId, productId, locationId],
      );
      const movements = await client.unsafe(
        `select movement_type, quantity_delta, on_hand_before, on_hand_after,
                reserved_after, available_after
           from public.stock_movements
          where business_id = $1::uuid and operation_namespace = 'inventory.receive-stock'
            and idempotency_key = 'receive-success'`,
        [businessId],
      );
      const outbox = await client.unsafe(
        `select event_type, payload->>'receivedQuantity' as received_quantity,
                payload->>'resultingAvailable' as resulting_available
           from public.outbox_events
          where business_id = $1::uuid and idempotency_key = 'receive-success'`,
        [businessId],
      );
      const idempotency = await client.unsafe(
        `select request_fingerprint, committed_at is not null as committed
           from public.idempotency_records
          where business_id = $1::uuid and idempotency_key = 'receive-success'`,
        [businessId],
      );

      expect(first.receivedQuantity).toBe(BigInt(10));
      expect(positions).toEqual([{ on_hand_quantity: "10", reserved_quantity: "0" }]);
      expect(movements).toEqual([{
        movement_type: "STOCK_RECEIVED",
        quantity_delta: "10",
        on_hand_before: "0",
        on_hand_after: "10",
        reserved_after: "0",
        available_after: "10",
      }]);
      expect(outbox).toEqual([{ event_type: "inventory.stock_received.v1", received_quantity: "10", resulting_available: "10" }]);
      expect(idempotency).toMatchObject([{ committed: true }]);
      return first;
    });

    expect(result.availableQuantity).toBe(BigInt(10));
    const afterRollback = await database().sql`
      select count(*)::int as count
      from public.inventory_positions
      where business_id = ${businessId}::uuid
    `;
    expect(afterRollback).toEqual([{ count: 0 }]);
  });

  it("rejects a different canonical command under the same idempotency key and denies Cashier before idempotency", async () => {
    await expect(observeRolledBackTransaction(managerActor, managerContext(), async (_client, service) => {
      await service.execute(command("receive-conflict", BigInt(4)));
      await expect(service.execute(command("receive-conflict", BigInt(5)))).rejects.toMatchObject({
        code: "IDEMPOTENCY_CONFLICT",
      });
      return true;
    })).resolves.toBe(true);

    const cashierContext = { ...managerContext(), actorId: cashierActor, role: "CASHIER" as const };
    await expect(observeRolledBackTransaction(cashierActor as never, cashierContext, async (_client, service) =>
      service.execute(command("cashier-denied")))).rejects.toEqual(new ReceiveStockError("NOT_AUTHORIZED"));
  });

  it("applies positive and negative adjustments without changing Reserved", async () => {
    const result = await observeRolledBackTransaction(managerActor, managerContext(), async (client, _service, adjustStock) => {
      const first = await adjustStock.execute(adjustCommand("adjust-gain", BigInt(9)));
      expect(await adjustStock.execute(adjustCommand("adjust-gain", BigInt(9)))).toEqual(first);
      await expect(adjustStock.execute(adjustCommand("adjust-invalid", BigInt(-10))))
        .rejects.toMatchObject({ code: "VALIDATION_FAILED" });
      const markerAfterDomainFailure = await client.unsafe(
        "select current_setting('request.inventory_internal_operation', true) as value",
      );
      expect(markerAfterDomainFailure).toEqual([{ value: "" }]);
      const second = await adjustStock.execute(adjustCommand("adjust-loss", BigInt(-4)));
      const marker = await client.unsafe(
        "select current_setting('request.inventory_internal_operation', true) as value",
      );
      expect(marker).toEqual([{ value: "" }]);

      const movements = await client.unsafe(
        `select movement_type, quantity_delta, on_hand_before, on_hand_after,
                reserved_after, available_after
           from public.stock_movements
          where business_id = $1::uuid and operation_namespace = 'inventory.adjust-stock'`,
        [businessId],
      );
      const outbox = await client.unsafe(
        `select event_type, payload->>'adjustmentQuantity' as adjustment_quantity
           from public.outbox_events
          where business_id = $1::uuid and operation_namespace = 'inventory.adjust-stock'`,
        [businessId],
      );

      expect(second.onHandQuantity).toBe(BigInt(5));
      expect(second.reservedQuantity).toBe(BigInt(0));
      expect(movements).toHaveLength(2);
      expect(movements).toEqual(expect.arrayContaining([
        {
          movement_type: "ADJUSTMENT_GAIN",
          quantity_delta: "9",
          on_hand_before: "0",
          on_hand_after: "9",
          reserved_after: "0",
          available_after: "9",
        },
        {
          movement_type: "ADJUSTMENT_LOSS",
          quantity_delta: "-4",
          on_hand_before: "9",
          on_hand_after: "5",
          reserved_after: "0",
          available_after: "5",
        },
      ]));
      expect(outbox).toHaveLength(2);
      expect(outbox).toEqual(expect.arrayContaining([
        { event_type: "inventory.stock_adjusted.v1", adjustment_quantity: "9" },
        { event_type: "inventory.stock_adjusted.v1", adjustment_quantity: "-4" },
      ]));
      return second;
    });

    expect(result.availableQuantity).toBe(BigInt(5));
  });

  it("reserves and releases without StockMovement or OnHand mutation", async () => {
    const result = await observeRolledBackTransaction(managerActor, managerContext(), async (
      client,
      service,
      _adjustStock,
      reserveStock,
      releaseStock,
    ) => {
      await service.execute(command("reserve-seed", BigInt(10)));
      const reserved = await reserveStock.execute(reserveCommand("reserve-one"));
      expect(await reserveStock.execute(reserveCommand("reserve-one"))).toEqual(reserved);
      const released = await releaseStock.execute(releaseCommand("release-one", reserved.reservationId));
      expect(await releaseStock.execute(releaseCommand("release-one", reserved.reservationId))).toEqual(released);
      const marker = await client.unsafe(
        "select current_setting('request.inventory_internal_operation', true) as value",
      );
      expect(marker).toEqual([{ value: "" }]);

      const position = await client.unsafe(
        `select on_hand_quantity, reserved_quantity
           from public.inventory_positions
          where business_id = $1::uuid and product_id = $2::uuid and location_id = $3::uuid`,
        [businessId, productId, locationId],
      );
      const reservation = await client.unsafe(
        `select quantity, source_namespace, source_reference, source_line_reference, status
           from public.stock_reservations
          where business_id = $1::uuid and source_reference = 'source-1'`,
        [businessId],
      );
      const reservationMovements = await client.unsafe(
        `select count(*)::int as count
           from public.stock_movements
          where business_id = $1::uuid
            and operation_namespace in ('inventory.reserve', 'inventory.release')`,
        [businessId],
      );
      const events = await client.unsafe(
        `select event_type, payload->>'status' as status
           from public.outbox_events
          where business_id = $1::uuid
            and operation_namespace in ('inventory.reserve', 'inventory.release')`,
        [businessId],
      );

      expect(position).toEqual([{ on_hand_quantity: "10", reserved_quantity: "0" }]);
      expect(reservation).toEqual([{
        quantity: "6",
        source_namespace: "provider-x",
        source_reference: "source-1",
        source_line_reference: "line-1",
        status: "RELEASED",
      }]);
      expect(reservationMovements).toEqual([{ count: 0 }]);
      expect(events).toHaveLength(2);
      expect(events).toEqual(expect.arrayContaining([
        { event_type: "inventory.stock_reserved.v1", status: "ACTIVE" },
        { event_type: "inventory.stock_released.v1", status: "RELEASED" },
      ]));
      return released;
    });

    expect(result.status).toBe("RELEASED");
    expect(result.onHandQuantity).toBe(BigInt(10));
    expect(result.reservedQuantity).toBe(BigInt(0));
  });

  it("consumes a reservation once and reduces OnHand and Reserved together", async () => {
    const result = await observeRolledBackTransaction(managerActor, managerContext(), async (
      client,
      service,
      _adjustStock,
      reserveStock,
      _releaseStock,
      consumeStock,
    ) => {
      await service.execute(command("consume-seed", BigInt(10)));
      const reserved = await reserveStock.execute(reserveCommand("consume-reserve"));
      const consumed = await consumeStock.execute(consumeCommand("consume-one", reserved.reservationId));
      expect(await consumeStock.execute(consumeCommand("consume-one", reserved.reservationId))).toEqual(consumed);
      expect(await consumeStock.execute(consumeCommand("consume-retry", reserved.reservationId))).toEqual({
        ...consumed,
        idempotencyKey: "consume-retry",
      });

      const position = await client.unsafe(
        `select on_hand_quantity, reserved_quantity
           from public.inventory_positions
          where business_id = $1::uuid and product_id = $2::uuid and location_id = $3::uuid`,
        [businessId, productId, locationId],
      );
      const movements = await client.unsafe(
        `select movement_type, quantity_delta, on_hand_before, on_hand_after,
                reserved_after, available_after
           from public.stock_movements
          where business_id = $1::uuid and operation_namespace = 'inventory.consume'
          `,
        [businessId],
      );
      const reservation = await client.unsafe(
        `select status, consumed_stock_movement_id is not null as has_movement
           from public.stock_reservations
          where business_id = $1::uuid and source_reference = 'source-1'`,
        [businessId],
      );

      expect(position).toEqual([{ on_hand_quantity: "4", reserved_quantity: "0" }]);
      expect(movements).toEqual([{
        movement_type: "SALE_SHIPMENT",
        quantity_delta: "-6",
        on_hand_before: "10",
        on_hand_after: "4",
        reserved_after: "0",
        available_after: "4",
      }]);
      expect(reservation).toEqual([{ status: "CONSUMED", has_movement: true }]);
      return consumed;
    });

    expect(result.status).toBe("CONSUMED");
    expect(result.stockMovementId).not.toBeNull();
    expect(result.onHandQuantity).toBe(BigInt(4));
    expect(result.reservedQuantity).toBe(BigInt(0));
  });

  it("rejects a second reservation for the same source identity with a different quantity", async () => {
    await expect(observeRolledBackTransaction(managerActor, managerContext(), async (
      _client,
      service,
      _adjustStock,
      reserveStock,
    ) => {
      await service.execute(command("source-conflict-seed", BigInt(10)));
      await reserveStock.execute(reserveCommand("source-one", BigInt(4)));
      await reserveStock.execute(reserveCommand("source-two", BigInt(5)));
      return true;
    })).rejects.toMatchObject({ code: "RESERVATION_CONFLICT" });
  });

  it("expands a Bundle into component reservations atomically", async () => {
    const result = await observeRolledBackTransaction(managerActor, managerContext(), async (
      client,
      service,
      _adjustStock,
      _reserveStock,
      _releaseStock,
      _consumeStock,
      reserveBundleStock,
    ) => {
      await service.execute(command("bundle-seed-one", BigInt(10)));
      await service.execute({
        ...command("bundle-seed-two", BigInt(10)),
        productId: componentProductId as never,
      });
      const first = await reserveBundleStock.execute(reserveBundleCommand("bundle-reserve"));
      expect(await reserveBundleStock.execute(reserveBundleCommand("bundle-reserve"))).toEqual(first);

      const positions = await client.unsafe(
        `select product_id, on_hand_quantity, reserved_quantity
           from public.inventory_positions
          where business_id = $1::uuid
            and product_id in ($2::uuid, $3::uuid)
          order by product_id`,
        [businessId, productId, componentProductId],
      );
      const reservations = await client.unsafe(
        `select product_id, quantity, status
           from public.stock_reservations
          where business_id = $1::uuid and source_reference = 'bundle-source-1'
          order by product_id`,
        [businessId],
      );
      const movements = await client.unsafe(
        `select count(*)::int as count
           from public.stock_movements
          where business_id = $1::uuid and operation_namespace = 'inventory.reserve-bundle'`,
        [businessId],
      );
      const events = await client.unsafe(
        `select event_type, payload->>'bundleId' as bundle_id
           from public.outbox_events
          where business_id = $1::uuid and operation_namespace = 'inventory.reserve-bundle'`,
        [businessId],
      );

      expect(first.componentReservations).toHaveLength(2);
      expect(positions).toEqual([
        { product_id: componentProductId, on_hand_quantity: "10", reserved_quantity: "2" },
        { product_id: productId, on_hand_quantity: "10", reserved_quantity: "4" },
      ].sort((left, right) => left.product_id.localeCompare(right.product_id)));
      expect(reservations).toEqual([
        { product_id: componentProductId, quantity: "2", status: "ACTIVE" },
        { product_id: productId, quantity: "4", status: "ACTIVE" },
      ].sort((left, right) => left.product_id.localeCompare(right.product_id)));
      expect(movements).toEqual([{ count: 0 }]);
      expect(events).toEqual([{ event_type: "inventory.bundle_reserved.v1", bundle_id: bundleId }]);
      return first;
    });

    expect(result.componentReservations.map((component) => component.quantity).sort()).toEqual([BigInt(2), BigInt(4)]);
  });

  it("reads tenant-scoped positions, immutable movements, and reservation history", async () => {
    await observeRolledBackTransaction(managerActor, managerContext(), async (
      _client,
      service,
      _adjustStock,
      reserveStock,
      _releaseStock,
      _consumeStock,
      _reserveBundleStock,
      queries,
    ) => {
      await service.execute(command("query-seed", BigInt(12)));
      await reserveStock.execute(reserveCommand("query-reserve", BigInt(5), "query-line"));
      const snapshot = await queries.snapshot(businessId, locationId, 10);

      expect(snapshot.locationLabel).toBe("Primary Location");
      expect(snapshot.positions).toEqual([expect.objectContaining({
        productId,
        onHandQuantity: BigInt(12),
        reservedQuantity: BigInt(5),
        availableQuantity: BigInt(7),
      })]);
      expect(snapshot.movements).toEqual([expect.objectContaining({
        productId,
        movementType: "STOCK_RECEIVED",
        quantityDelta: BigInt(12),
        availableAfter: BigInt(12),
      })]);
      expect(snapshot.reservations).toEqual([expect.objectContaining({
        productId,
        quantity: BigInt(5),
        sourceNamespace: "provider-x",
        sourceReference: "source-1",
        sourceLineReference: "query-line",
        status: "ACTIVE",
      })]);
      return true;
    });

    await database().sql`
      insert into public.inventory_positions (
        business_id, product_id, location_id, on_hand_quantity, reserved_quantity
      ) values (${businessId}::uuid, ${productId}::uuid, ${locationId}::uuid, 12, 5)
    `;
    try {
      const cashierContext = { ...managerContext(), actorId: cashierActor, role: "CASHIER" as const };
      const cashierSnapshot = await observeRolledBackTransaction(cashierActor as never, cashierContext, async (
        _client,
        _service,
        _adjustStock,
        _reserveStock,
        _releaseStock,
        _consumeStock,
        _reserveBundleStock,
        queries,
      ) => queries.snapshot(businessId, locationId));
      expect(cashierSnapshot.locationLabel).toBe("Primary Location");
      expect(cashierSnapshot.positions).toHaveLength(1);
      expect(cashierSnapshot.movements).toEqual([]);
      expect(cashierSnapshot.reservations).toEqual([]);
    } finally {
      await database().sql`delete from public.inventory_positions where business_id = ${businessId}::uuid`;
    }
  });

  it("rolls back the position, movement, and idempotency claim when the outbox write conflicts", async () => {
    await expect(observeRolledBackTransaction(managerActor, managerContext(), async (client, service) => {
      await client.unsafe("select set_config('request.inventory_internal_operation', 'inventory.receive-stock', true)");
      await client.unsafe(
        `insert into public.outbox_events (
           id, business_id, aggregate_type, aggregate_id, event_type, payload,
           actor_id, operation_namespace, idempotency_key
         ) values ($1::uuid, $2::uuid, 'INVENTORY_POSITION', $3::uuid,
           'inventory.stock_received.v1', '{}'::jsonb, $4::uuid,
           'inventory.receive-stock', 'outbox-conflict')`,
        [randomUUID(), businessId, randomUUID(), managerActor],
      );
      await service.execute(command("outbox-conflict", BigInt(6)));
      return true;
    })).rejects.toMatchObject({ code: "PERSISTENCE_FAILED" });

    const afterRollback = await database().sql`
      select
        (select count(*)::int from public.inventory_positions where business_id = ${businessId}::uuid) as positions,
        (select count(*)::int from public.stock_movements where business_id = ${businessId}::uuid) as movements,
        (select count(*)::int from public.idempotency_records where business_id = ${businessId}::uuid and idempotency_key = 'outbox-conflict') as idempotency
    `;
    expect(afterRollback).toEqual([{ positions: 0, movements: 0, idempotency: 0 }]);
  });

  it("permits the same idempotency identity to retry after the failed transaction rolls back", async () => {
    const idempotencyKey = "retry-after-rollback";
    await database().sql`
      insert into public.outbox_events (
        id, business_id, aggregate_type, aggregate_id, event_type, payload,
        actor_id, operation_namespace, idempotency_key
      ) values (
        ${randomUUID()}::uuid, ${businessId}::uuid, 'INVENTORY_POSITION', ${randomUUID()}::uuid,
        'inventory.stock_received.v1', '{}'::jsonb, ${managerActor}::uuid,
        'inventory.receive-stock', ${idempotencyKey}
      )
    `;

    const firstAttempt = new ReceiveStock(
      { getExecutionContext: async () => managerContext() },
      new DrizzleTransactionManager(runtimeDatabase()),
      new DrizzleInventoryRepositoryFactory(),
      new DrizzleCatalogRepositoryFactory(),
    );
    await expect(firstAttempt.execute(command(idempotencyKey, BigInt(6)))).rejects.toMatchObject({ code: "PERSISTENCE_FAILED" });
    await database().sql`delete from public.outbox_events where business_id = ${businessId}::uuid and operation_namespace = 'inventory.receive-stock' and idempotency_key = ${idempotencyKey}`;

    const secondAttempt = new ReceiveStock(
      { getExecutionContext: async () => managerContext() },
      new DrizzleTransactionManager(runtimeDatabase()),
      new DrizzleInventoryRepositoryFactory(),
      new DrizzleCatalogRepositoryFactory(),
    );
    const result = await secondAttempt.execute(command(idempotencyKey, BigInt(6)));
    expect(result.receivedQuantity).toBe(BigInt(6));
    const committed = await database().sql`
      select on_hand_quantity, count(*)::int as idempotency_count
        from public.inventory_positions
       where business_id = ${businessId}::uuid and product_id = ${productId}::uuid and location_id = ${locationId}::uuid
       group by on_hand_quantity
    `;
    expect(committed).toEqual([{ on_hand_quantity: "6", idempotency_count: 1 }]);
    await database().sql`delete from public.stock_movements where business_id = ${businessId}::uuid`;
    await database().sql`delete from public.outbox_events where business_id = ${businessId}::uuid`;
    await database().sql`delete from public.idempotency_records where business_id = ${businessId}::uuid`;
    await database().sql`delete from public.inventory_positions where business_id = ${businessId}::uuid`;
  });
});
