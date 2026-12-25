import { randomUUID } from "node:crypto";
import type { TransactionSql } from "postgres";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { DrizzleCatalogRepositoryFactory, asProductId } from "../../src/modules/catalog";
import {
  DrizzleInventoryRepositoryFactory,
  InventoryRepositoryError,
  RECEIVE_STOCK_OPERATION_NAMESPACE,
  ReceiveStock,
  ReceiveStockError,
  asStockMovementId,
  type InventoryRepository,
  type InventoryRepositoryFactory,
  type ReceiveStockCommand,
  type StockMovementId,
} from "../../src/modules/inventory";
import {
  createDatabaseConnection,
  createVerifiedRuntimeDatabaseConnection,
  type DatabaseConnection,
} from "../../src/shared/infrastructure/database/client";
import { postgresErrorCode } from "../../src/shared/infrastructure/database/postgres-error";
import {
  DrizzleTransactionManager,
  withTransactionContext,
} from "../../src/shared/infrastructure/database/transaction-manager";
import type { ExecutionContext } from "../../src/shared/primitives/execution-context";
import { asActorId, asBusinessId, asLocationId, asMembershipId } from "../../src/shared/primitives/identifiers";
import {
  TransactionCommitError,
  TransactionScopeError,
  type TransactionContext,
  type TransactionManager,
} from "../../src/shared/primitives/transaction";

class MovementOmittedInventoryRepositoryFactory implements InventoryRepositoryFactory {
  private readonly inner = new DrizzleInventoryRepositoryFactory();

  forTransaction(context: TransactionContext): InventoryRepository {
    const repository = this.inner.forTransaction(context);
    return {
      claimIdempotency: (input) => repository.claimIdempotency(input),
      completeIdempotency: (recordId, outcome) => repository.completeIdempotency(recordId, outcome),
      lockOrCreatePosition: (state) => repository.lockOrCreatePosition(state),
      savePosition: (position) => repository.savePosition(position),
      appendStockMovement: (): Promise<StockMovementId> => Promise.resolve(asStockMovementId(randomUUID())),
      appendOutboxEvent: (input) => repository.appendOutboxEvent(input),
    };
  }
}

class OuterHandleInventoryRepositoryFactory implements InventoryRepositoryFactory {
  private readonly inner = new DrizzleInventoryRepositoryFactory();

  constructor(private readonly outerTransaction: TransactionContext) {}

  forTransaction(_context: TransactionContext): InventoryRepository {
    return this.inner.forTransaction(this.outerTransaction);
  }
}

async function captureRejection(work: () => Promise<object | void>): Promise<Error | undefined> {
  try {
    await work();
    return undefined;
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
}

function assertReceiveStockFailure(caught: Error | undefined, expectedCode: ReceiveStockError["code"]): ReceiveStockError {
  expect(caught).toBeInstanceOf(ReceiveStockError);
  if (!(caught instanceof ReceiveStockError)) throw new TypeError("Expected ReceiveStockError");
  expect(caught.code).toBe(expectedCode);
  return caught;
}

function describeCommitFailure(cause: unknown) {
  if (!(cause instanceof TransactionCommitError)) return null;
  return { phase: cause.phase, reason: cause.reason, code: cause.code, sqlState: postgresErrorCode(cause) };
}

function describeScopeFailure(cause: unknown) {
  return cause instanceof TransactionScopeError ? cause.code : null;
}

async function isBlankPooledMarker(client: TransactionContext): Promise<boolean> {
  const rows = await client.query("select current_setting('request.inventory_internal_operation', true) as value");
  const value = rows[0]?.value;
  return value === "" || value === null;
}

async function runAsFixtureActor<T>(db: DatabaseConnection, actorId: string, work: (client: TransactionSql) => Promise<T>): Promise<T> {
  const result = await db.sql.begin<Promise<T>>(async (client) => {
    await client.unsafe("select set_config('request.jwt.claim.sub', $1, true)", [actorId]);
    return work(client);
  });
  return result;
}

async function clearInventoryRows(db: DatabaseConnection, businessId: string): Promise<void> {
  await db.sql`delete from public.stock_movements where business_id = ${businessId}::uuid`;
  await db.sql`delete from public.outbox_events where business_id = ${businessId}::uuid`;
  await db.sql`delete from public.idempotency_records where business_id = ${businessId}::uuid`;
  await db.sql`delete from public.inventory_positions where business_id = ${businessId}::uuid`;
}

async function readInventoryCounts(db: DatabaseConnection, businessId: string) {
  const rows = await db.sql`
    select
      (select count(*)::int from public.inventory_positions where business_id = ${businessId}::uuid) as positions,
      (select count(*)::int from public.stock_movements where business_id = ${businessId}::uuid) as movements,
      (select count(*)::int from public.outbox_events where business_id = ${businessId}::uuid) as outbox,
      (select count(*)::int from public.idempotency_records where business_id = ${businessId}::uuid) as idempotency
  `;
  return rows[0];
}

function buildReceiveService(
  context: ExecutionContext,
  transactions: TransactionManager,
  inventoryFactory: InventoryRepositoryFactory = new DrizzleInventoryRepositoryFactory(),
): ReceiveStock {
  return new ReceiveStock(
    { getExecutionContext: () => Promise.resolve(context) },
    transactions,
    inventoryFactory,
    new DrizzleCatalogRepositoryFactory(),
  );
}

describe("ReceiveStock Phase 2A.2 scoped transaction PG17 integration", () => {
  let admin: DatabaseConnection | undefined;
  let runtime: DatabaseConnection | undefined;
  let runtimeRoleName = "";

  const ownerActor = asActorId(randomUUID());
  const managerActor = asActorId(randomUUID());
  const cashierActor = asActorId(randomUUID());
  const outsiderActor = asActorId(randomUUID());
  const businessId = asBusinessId(randomUUID());
  const locationId = asLocationId(randomUUID());
  const productId = asProductId(randomUUID());
  let managerMembershipId = "";
  let cashierMembershipId = "";

  const db = (): DatabaseConnection => {
    if (!admin) throw new Error("Admin database is not initialized");
    return admin;
  };
  const rt = (): DatabaseConnection => {
    if (!runtime) throw new Error("Runtime database is not initialized");
    return runtime;
  };
  const managerContext = (): ExecutionContext => ({
    actorId: managerActor,
    businessId,
    locationId,
    membershipId: asMembershipId(managerMembershipId),
    role: "MANAGER",
  });
  const command = (idempotencyKey: string, quantity = BigInt(10)): ReceiveStockCommand => ({
    businessId,
    locationId,
    productId,
    quantity,
    idempotencyKey,
  });

  beforeAll(async () => {
    admin = createDatabaseConnection(undefined, { max: 5 });
    try {
      for (const [actor, label] of [
        [ownerActor, "owner"],
        [managerActor, "manager"],
        [cashierActor, "cashier"],
        [outsiderActor, "outsider"],
      ]) {
        await db().sql`
          insert into auth.users (
            id, aud, role, email, email_confirmed_at, created_at, updated_at,
            raw_app_meta_data, raw_user_meta_data
          ) values (
            ${actor}::uuid, 'authenticated', 'authenticated',
            ${`receive-scope-${label}-${actor}@example.test`}, now(), now(), now(),
            '{}'::jsonb, '{}'::jsonb
          )
        `;
      }
      await db().sql`
        insert into public.businesses (id, name, created_by)
        values (${businessId}::uuid, 'Receive Stock Scope Business', ${ownerActor}::uuid)
      `;
      await runAsFixtureActor(db(), ownerActor, async (client) => {
        await client.unsafe(
          `insert into public.business_memberships (business_id, user_id, role, is_active)
           values ($1::uuid, $2::uuid, 'OWNER', true),
                  ($1::uuid, $3::uuid, 'MANAGER', true),
                  ($1::uuid, $4::uuid, 'CASHIER', true)`,
          [businessId, ownerActor, managerActor, cashierActor],
        );
        await client.unsafe(
          `insert into public.locations (id, business_id, name, is_active)
           values ($1::uuid, $2::uuid, 'Primary Scope Location', true)`,
          [locationId, businessId],
        );
      });
      await runAsFixtureActor(db(), managerActor, async (client) => {
        await client.unsafe(
          `insert into public.products (id, business_id, sku, sku_normalized, name, category, status)
           values ($1::uuid, $2::uuid, 'SCOPE-1', 'scope-1', 'Scope Product', 'General', 'ACTIVE')`,
          [productId, businessId],
        );
      });
      const memberships = await db().sql`
        select id, user_id from public.business_memberships
        where business_id = ${businessId}::uuid
          and user_id in (${managerActor}::uuid, ${cashierActor}::uuid)
      `;
      for (const row of memberships) {
        if (String(row.user_id) === managerActor) managerMembershipId = String(row.id);
        if (String(row.user_id) === cashierActor) cashierMembershipId = String(row.id);
      }

      runtimeRoleName = `receive_scope_runtime_${randomUUID().replaceAll("-", "")}`;
      const password = randomUUID();
      await db().sql.unsafe(
        `create role ${runtimeRoleName} login nosuperuser nocreatedb nocreaterole noinherit noreplication nobypassrls password '${password}'`,
      );
      await db().sql.unsafe(`grant inventory_app to ${runtimeRoleName} with inherit false, set true`);
      runtime = await createVerifiedRuntimeDatabaseConnection(
        `postgresql://${runtimeRoleName}:${password}@127.0.0.1:54322/postgres`,
        { max: 5 },
      );
    } catch (error) {
      await runtime?.close();
      runtime = undefined;
      if (runtimeRoleName) await db().sql.unsafe(`drop role if exists ${runtimeRoleName}`);
      await db().sql`delete from public.businesses where id = ${businessId}::uuid`;
      await db().sql`delete from auth.users where id in (${ownerActor}::uuid, ${managerActor}::uuid, ${cashierActor}::uuid, ${outsiderActor}::uuid)`;
      await db().close();
      admin = undefined;
      throw error;
    }
  });

  afterEach(async () => {
    if (admin) await clearInventoryRows(db(), businessId);
  });

  afterAll(async () => {
    await runtime?.close();
    runtime = undefined;
    if (!admin) return;
    await clearInventoryRows(db(), businessId);
    await db().sql`delete from public.businesses where id = ${businessId}::uuid`;
    await db().sql`delete from auth.users where id in (${ownerActor}::uuid, ${managerActor}::uuid, ${cashierActor}::uuid, ${outsiderActor}::uuid)`;
    if (runtimeRoleName) await db().sql.unsafe(`drop role if exists ${runtimeRoleName}`);
    await db().close();
    admin = undefined;
  });

  it("commits ReceiveStock atomically through typed scope, replays identically, rejects conflict, and leaks no marker", async () => {
    const transactions = new DrizzleTransactionManager(rt());
    const service = buildReceiveService(managerContext(), transactions);

    const committed = await service.execute(command("commit-scope-1", BigInt(10)));
    expect(committed).toMatchObject({
      businessId,
      locationId,
      productId,
      operationNamespace: RECEIVE_STOCK_OPERATION_NAMESPACE,
      idempotencyKey: "commit-scope-1",
      actorId: managerActor,
      receivedQuantity: BigInt(10),
      onHandQuantity: BigInt(10),
      reservedQuantity: BigInt(0),
      availableQuantity: BigInt(10),
    });

    const pooledMarkerBlank = await transactions.withinActorTransaction(managerActor, (tx) =>
      isBlankPooledMarker(tx),
    );
    expect(pooledMarkerBlank).toBe(true);
    expect(await readInventoryCounts(db(), businessId)).toEqual({ positions: 1, movements: 1, outbox: 1, idempotency: 1 });

    const replay = await service.execute(command("commit-scope-1", BigInt(10)));
    expect(replay).toEqual(committed);
    expect(await readInventoryCounts(db(), businessId)).toEqual({ positions: 1, movements: 1, outbox: 1, idempotency: 1 });

    const conflictErr = await captureRejection(() => service.execute(command("commit-scope-1", BigInt(11))));
    const typedConflict = assertReceiveStockFailure(conflictErr, "IDEMPOTENCY_CONFLICT");
    expect(typedConflict.cause).toBeInstanceOf(InventoryRepositoryError);
    expect(await readInventoryCounts(db(), businessId)).toEqual({ positions: 1, movements: 1, outbox: 1, idempotency: 1 });
  });

  it("restores an ambient inventory operation marker across ReceiveStock execution", async () => {
    const observed = await rt().sql.begin(async (client) => {
      await client.unsafe("set local role inventory_app");
      await client.unsafe("select set_config('request.jwt.claim.sub', $1, true)", [managerActor]);
      return withTransactionContext(client, rt().sql.options, (outerTx) =>
        outerTx.withOperationScope("inventory.adjust-stock", async (ambientTx) => {
          const transactions: TransactionManager = {
            withinTransaction: (work) => work(ambientTx),
            withinActorTransaction: (_actor, work) => work(ambientTx),
          };
          const service = buildReceiveService(managerContext(), transactions);
          const result = await service.execute(command("ambient-restore-1", BigInt(7)));
          const markerRows = await ambientTx.query(
            "select current_setting('request.inventory_internal_operation', true) as value",
          );
          return { result, restoredMarker: markerRows[0]?.value };
        }),
      );
    });

    expect(observed.result.receivedQuantity).toBe(BigInt(7));
    expect(observed.restoredMarker).toBe("inventory.adjust-stock");
    expect(await readInventoryCounts(db(), businessId)).toEqual({ positions: 1, movements: 1, outbox: 1, idempotency: 1 });
  });

  it("rolls back completely on pre-commit outbox conflict (23505), preserves cause, and commits on retry", async () => {
    const idempotencyKey = "outbox-rollback-retry-1";
    await db().sql`
      insert into public.outbox_events (
        id, business_id, aggregate_type, aggregate_id, event_type, payload,
        actor_id, operation_namespace, idempotency_key
      ) values (
        ${randomUUID()}::uuid, ${businessId}::uuid, 'INVENTORY_POSITION', ${randomUUID()}::uuid,
        'inventory.stock_received.v1', '{}'::jsonb, ${managerActor}::uuid,
        'inventory.receive-stock', ${idempotencyKey}
      )
    `;

    const service = buildReceiveService(managerContext(), new DrizzleTransactionManager(rt()));
    const caught = await captureRejection(() => service.execute(command(idempotencyKey, BigInt(6))));
    const typed = assertReceiveStockFailure(caught, "PERSISTENCE_FAILED");
    expect(typed.cause).toBeInstanceOf(InventoryRepositoryError);
    expect(typed.cause).not.toBeInstanceOf(TransactionCommitError);
    expect(postgresErrorCode(typed.cause)).toBe("23505");
    expect(await readInventoryCounts(db(), businessId)).toEqual({ positions: 0, movements: 0, outbox: 1, idempotency: 0 });

    await db().sql`
      delete from public.outbox_events
       where business_id = ${businessId}::uuid
         and operation_namespace = 'inventory.receive-stock'
         and idempotency_key = ${idempotencyKey}
    `;

    const retried = await service.execute(command(idempotencyKey, BigInt(6)));
    expect(retried.receivedQuantity).toBe(BigInt(6));
    expect(await readInventoryCounts(db(), businessId)).toEqual({ positions: 1, movements: 1, outbox: 1, idempotency: 1 });
  });

  it("preserves application and PostgreSQL 42501 authorization boundaries with full rollback", async () => {
    const cashierContext: ExecutionContext = {
      actorId: cashierActor,
      businessId,
      locationId,
      membershipId: asMembershipId(cashierMembershipId),
      role: "CASHIER",
    };
    const cashierService = buildReceiveService(cashierContext, new DrizzleTransactionManager(rt()));
    await expect(cashierService.execute(command("cashier-auth-1", BigInt(4)))).rejects.toEqual(
      new ReceiveStockError("NOT_AUTHORIZED"),
    );

    const forgedService = buildReceiveService({ ...managerContext(), actorId: outsiderActor }, new DrizzleTransactionManager(rt()));
    const rlsErr = await captureRejection(() => forgedService.execute(command("forged-rls-1", BigInt(4))));
    const typed = assertReceiveStockFailure(rlsErr, "NOT_AUTHORIZED");
    expect(typed.cause).toBeInstanceOf(InventoryRepositoryError);
    expect(typed.cause).not.toBeInstanceOf(TransactionCommitError);
    expect(postgresErrorCode(typed.cause)).toBe("42501");
    expect(await readInventoryCounts(db(), businessId)).toEqual({ positions: 0, movements: 0, outbox: 0, idempotency: 0 });
  });

  it("distinguishes deferred Sprint 4G commit-phase 23514 failure via TransactionCommitError cause and rolls back", async () => {
    const service = buildReceiveService(
      managerContext(),
      new DrizzleTransactionManager(rt()),
      new MovementOmittedInventoryRepositoryFactory(),
    );

    const caught = await captureRejection(() => service.execute(command("deferred-commit-23514", BigInt(8))));
    const typed = assertReceiveStockFailure(caught, "INVALID_STATE");
    expect(describeCommitFailure(typed.cause)).toEqual({
      phase: "commit",
      reason: "INVALID_STATE",
      code: "23514",
      sqlState: "23514",
    });
    expect(await readInventoryCounts(db(), businessId)).toEqual({ positions: 0, movements: 0, outbox: 0, idempotency: 0 });
  });

  it("surfaces TransactionScopeError cause when a factory uses the outer handle during ReceiveStock scope", async () => {
    const caught = await rt().sql.begin(async (client) => {
      await client.unsafe("set local role inventory_app");
      await client.unsafe("select set_config('request.jwt.claim.sub', $1, true)", [managerActor]);
      return withTransactionContext(client, rt().sql.options, (outerTx) => {
        const transactions: TransactionManager = {
          withinTransaction: (work) => work(outerTx),
          withinActorTransaction: (_actor, work) => work(outerTx),
        };
        const service = buildReceiveService(
          managerContext(),
          transactions,
          new OuterHandleInventoryRepositoryFactory(outerTx),
        );
        return captureRejection(() => service.execute(command("outer-handle-scope-err", BigInt(3))));
      });
    });

    const typed = assertReceiveStockFailure(caught, "PERSISTENCE_FAILED");
    expect(describeScopeFailure(typed.cause)).toBe("OVERLAPPING_SCOPE");
    expect(typed.cause).not.toBeInstanceOf(TransactionCommitError);
    expect(await readInventoryCounts(db(), businessId)).toEqual({ positions: 0, movements: 0, outbox: 0, idempotency: 0 });
  });
});
