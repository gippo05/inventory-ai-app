import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { DrizzleCatalogRepositoryFactory, asBundleId, asProductId } from "../../src/modules/catalog";
import {
  ADJUST_STOCK_OPERATION_NAMESPACE, AdjustStock, AdjustStockError,
  CONSUME_STOCK_OPERATION_NAMESPACE, ConsumeStock, DrizzleInventoryRepositoryFactory,
  InventoryRepositoryError, RELEASE_STOCK_OPERATION_NAMESPACE, RESERVE_BUNDLE_OPERATION_NAMESPACE,
  RESERVE_STOCK_OPERATION_NAMESPACE, ReleaseStock, ReserveBundleStock, ReserveStock,
  StockReservationError, asStockMovementId, type StockReservationRepository, type StockReservationRepositoryFactory,
} from "../../src/modules/inventory";
import { createDatabaseConnection, createVerifiedRuntimeDatabaseConnection, type DatabaseConnection } from "../../src/shared/infrastructure/database/client";
import { postgresErrorCode } from "../../src/shared/infrastructure/database/postgres-error";
import { DrizzleTransactionManager, withTransactionContext } from "../../src/shared/infrastructure/database/transaction-manager";
import type { ExecutionContext } from "../../src/shared/primitives/execution-context";
import { asActorId, asBusinessId, asLocationId, asMembershipId } from "../../src/shared/primitives/identifiers";
import { TransactionCommitError, TransactionScopeError, type TransactionContext, type TransactionManager } from "../../src/shared/primitives/transaction";

interface TenantIds {
  readonly ownerActor: ReturnType<typeof asActorId>;
  readonly managerActor: ReturnType<typeof asActorId>;
  readonly businessId: ReturnType<typeof asBusinessId>;
  readonly locationId: ReturnType<typeof asLocationId>;
  readonly productA: ReturnType<typeof asProductId>;
  readonly productB: ReturnType<typeof asProductId>;
  readonly bundleId: ReturnType<typeof asBundleId>;
}

interface TenantFixture extends TenantIds {
  readonly admin: DatabaseConnection;
  readonly runtime: DatabaseConnection;
  readonly runtimeRoleName: string;
  readonly managerContext: ExecutionContext;
}

async function seedCatalogAndMembers(db: DatabaseConnection, ids: TenantIds) {
  await db.sql`
    insert into auth.users (id, aud, role, email, email_confirmed_at, created_at, updated_at, raw_app_meta_data, raw_user_meta_data)
    values (${ids.ownerActor}::uuid, 'authenticated', 'authenticated', ${`a4-owner-${ids.ownerActor}@example.test`}, now(), now(), now(), '{}'::jsonb, '{}'::jsonb),
           (${ids.managerActor}::uuid, 'authenticated', 'authenticated', ${`a4-mgr-${ids.managerActor}@example.test`}, now(), now(), now(), '{}'::jsonb, '{}'::jsonb)
  `;
  await db.sql`insert into public.businesses (id, name, created_by) values (${ids.businessId}::uuid, 'A4 Scope Business', ${ids.ownerActor}::uuid)`;
  await db.sql.begin(async (client) => {
    await client.unsafe("select set_config('request.jwt.claim.sub', $1, true)", [ids.ownerActor]);
    await client.unsafe(
      `insert into public.business_memberships (business_id, user_id, role, is_active) values ($1::uuid, $2::uuid, 'OWNER', true), ($1::uuid, $3::uuid, 'MANAGER', true)`,
      [ids.businessId, ids.ownerActor, ids.managerActor],
    );
    await client.unsafe(`insert into public.locations (id, business_id, name, is_active) values ($1::uuid, $2::uuid, 'Main Loc', true)`, [ids.locationId, ids.businessId]);
  });
  await db.sql.begin(async (client) => {
    await client.unsafe("select set_config('request.jwt.claim.sub', $1, true)", [ids.managerActor]);
    await client.unsafe(
      `insert into public.products (id, business_id, sku, sku_normalized, name, category, status)
       values ($1::uuid, $3::uuid, 'A4-A', 'a4-a', 'Prod A', 'General', 'ACTIVE'), ($2::uuid, $3::uuid, 'A4-B', 'a4-b', 'Prod B', 'General', 'ACTIVE')`,
      [ids.productA, ids.productB, ids.businessId],
    );
    await client.unsafe(`insert into public.bundles (id, business_id, sku, sku_normalized, name, status) values ($1::uuid, $2::uuid, 'A4-KIT', 'a4-kit', 'Kit', 'ACTIVE')`, [ids.bundleId, ids.businessId]);
    await client.unsafe(`insert into public.bundle_components (business_id, bundle_id, product_id, required_quantity) values ($1::uuid, $2::uuid, $3::uuid, 1), ($1::uuid, $2::uuid, $4::uuid, 2)`, [ids.businessId, ids.bundleId, ids.productB, ids.productA]);
  });
}

async function createTenantFixture(): Promise<TenantFixture> {
  const admin = createDatabaseConnection(undefined, { max: 5 });
  const ids: TenantIds = {
    ownerActor: asActorId(randomUUID()), managerActor: asActorId(randomUUID()),
    businessId: asBusinessId(randomUUID()), locationId: asLocationId(randomUUID()),
    productA: asProductId(randomUUID()), productB: asProductId(randomUUID()), bundleId: asBundleId(randomUUID()),
  };
  let runtimeRoleName = "";
  let runtime: DatabaseConnection | undefined;
  try {
    await seedCatalogAndMembers(admin, ids);
    const memberships = await admin.sql`select id from public.business_memberships where business_id = ${ids.businessId}::uuid and user_id = ${ids.managerActor}::uuid`;
    const membershipId = asMembershipId(String(memberships[0]?.id ?? ""));
    runtimeRoleName = `inv_a4_runtime_${randomUUID().replaceAll("-", "")}`;
    const password = randomUUID();
    await admin.sql.unsafe(`create role ${runtimeRoleName} login nosuperuser nocreatedb nocreaterole noinherit noreplication nobypassrls password '${password}'`);
    await admin.sql.unsafe(`grant inventory_app to ${runtimeRoleName} with inherit false, set true`);
    runtime = await createVerifiedRuntimeDatabaseConnection(`postgresql://${runtimeRoleName}:${password}@127.0.0.1:54322/postgres`, { max: 5 });
    const managerContext: ExecutionContext = { actorId: ids.managerActor, businessId: ids.businessId, locationId: ids.locationId, membershipId, role: "MANAGER" };
    return { admin, runtime, runtimeRoleName, ...ids, managerContext };
  } catch (error) {
    await runtime?.close();
    if (runtimeRoleName) await admin.sql.unsafe(`drop role if exists ${runtimeRoleName}`);
    await admin.sql`delete from public.businesses where id = ${ids.businessId}::uuid`;
    await admin.sql`delete from auth.users where id in (${ids.ownerActor}::uuid, ${ids.managerActor}::uuid)`;
    await admin.close();
    throw error;
  }
}

async function clearInventoryRows(db: DatabaseConnection, businessId: string) {
  await db.sql`delete from public.stock_reservations where business_id = ${businessId}::uuid`;
  await db.sql`delete from public.stock_movements where business_id = ${businessId}::uuid`;
  await db.sql`delete from public.outbox_events where business_id = ${businessId}::uuid`;
  await db.sql`delete from public.idempotency_records where business_id = ${businessId}::uuid`;
  await db.sql`delete from public.inventory_positions where business_id = ${businessId}::uuid`;
}

async function readCounts(db: DatabaseConnection, businessId: string) {
  const rows = await db.sql`
    select (select count(*)::int from public.inventory_positions where business_id = ${businessId}::uuid) as positions,
           (select count(*)::int from public.stock_movements where business_id = ${businessId}::uuid) as movements,
           (select count(*)::int from public.stock_reservations where business_id = ${businessId}::uuid) as reservations,
           (select count(*)::int from public.outbox_events where business_id = ${businessId}::uuid) as outbox,
           (select count(*)::int from public.idempotency_records where business_id = ${businessId}::uuid) as idempotency
  `;
  return rows[0];
}

async function readMarker(tx: TransactionContext): Promise<string> {
  const rows = await tx.query("select coalesce(current_setting('request.inventory_internal_operation', true), '') as value");
  return String(rows[0]?.value ?? "");
}

function createProbingFactory(probes: string[]): StockReservationRepositoryFactory {
  const inner = new DrizzleInventoryRepositoryFactory();
  return {
    forTransaction(context) {
      const repo = inner.forTransaction(context);
      const claim = repo.claimIdempotency.bind(repo);
      repo.claimIdempotency = async (input) => { probes.push(await readMarker(context)); return claim(input); };
      return repo;
    },
  };
}

function createMovementOmittedFactory(fakeMovementId = asStockMovementId(randomUUID())): StockReservationRepositoryFactory {
  const inner = new DrizzleInventoryRepositoryFactory();
  return {
    forTransaction(context): StockReservationRepository {
      const repo = inner.forTransaction(context);
      repo.appendStockMovement = () => Promise.resolve(fakeMovementId);
      return repo;
    },
  };
}

function buildCommands(context: ExecutionContext, transactions: TransactionManager, invFactory: StockReservationRepositoryFactory = new DrizzleInventoryRepositoryFactory()) {
  const ctx = { getExecutionContext: () => Promise.resolve(context) };
  const cat = new DrizzleCatalogRepositoryFactory();
  return {
    adjust: new AdjustStock(ctx, transactions, invFactory, cat),
    reserve: new ReserveStock(ctx, transactions, invFactory, cat),
    reserveBundle: new ReserveBundleStock(ctx, transactions, invFactory, cat),
    release: new ReleaseStock(ctx, transactions, invFactory),
    consume: new ConsumeStock(ctx, transactions, invFactory),
  };
}

async function captureError<T>(work: () => Promise<T>): Promise<Error | undefined> {
  try { await work(); return undefined; } catch (error) { return error instanceof Error ? error : new Error(String(error)); }
}

function describeCommit(err: Error | undefined) {
  if (!(err instanceof AdjustStockError) && !(err instanceof StockReservationError)) return null;
  if (!(err.cause instanceof TransactionCommitError)) return null;
  return { kind: err.name, code: err.code, phase: err.cause.phase, reason: err.cause.reason, sqlState: postgresErrorCode(err.cause) };
}

function describeScope(err: Error | undefined) {
  if (!(err instanceof AdjustStockError) && !(err instanceof StockReservationError)) return null;
  if (!(err.cause instanceof TransactionScopeError)) return null;
  return { kind: err.name, code: err.code, scopeCode: err.cause.code, isCommit: err.cause instanceof TransactionCommitError };
}

function describeConflict(err: Error | undefined) {
  return err instanceof AdjustStockError
    ? { code: err.code, isRepoCause: err.cause instanceof InventoryRepositoryError }
    : null;
}

function runInAmbientScope(f: TenantFixture, probes: string[]) {
  return f.runtime.sql.begin(async (client) => {
    await client.unsafe("set local role inventory_app");
    await client.unsafe("select set_config('request.jwt.claim.sub', $1, true)", [f.managerActor]);
    return withTransactionContext(client, f.runtime.sql.options, (outerTx) =>
      outerTx.withOperationScope("inventory.receive-stock", async (ambientTx) => {
        const txMgr: TransactionManager = { withinTransaction: (w) => w(ambientTx), withinActorTransaction: (_a, w) => w(ambientTx) };
        const cmds = buildCommands(f.managerContext, txMgr, createProbingFactory(probes));
        const first = await cmds.adjust.execute({ businessId: f.businessId, locationId: f.locationId, productId: f.productA, quantityDelta: BigInt(10), idempotencyKey: "a4-adj-1" });
        const afterMarker = await readMarker(ambientTx);
        const replay = await cmds.adjust.execute({ businessId: f.businessId, locationId: f.locationId, productId: f.productA, quantityDelta: BigInt(10), idempotencyKey: "a4-adj-1" });
        return { first, replay, afterMarker };
      }),
    );
  });
}

function runOuterHandleMisuse(f: TenantFixture, work: (cmds: ReturnType<typeof buildCommands>) => Promise<object>) {
  return f.runtime.sql.begin(async (client) => {
    await client.unsafe("set local role inventory_app");
    await client.unsafe("select set_config('request.jwt.claim.sub', $1, true)", [f.managerActor]);
    return withTransactionContext(client, f.runtime.sql.options, (outerTx) => {
      const txMgr: TransactionManager = { withinTransaction: (w) => w(outerTx), withinActorTransaction: (_a, w) => w(outerTx) };
      const outerFactory: StockReservationRepositoryFactory = { forTransaction: () => new DrizzleInventoryRepositoryFactory().forTransaction(outerTx) };
      return captureError(() => work(buildCommands(f.managerContext, txMgr, outerFactory)));
    });
  });
}

let fixture: TenantFixture | undefined;
const activeFixture = (): TenantFixture => {
  if (!fixture) throw new Error("Fixture not initialized");
  return fixture;
};

beforeAll(async () => { fixture = await createTenantFixture(); });
afterEach(async () => { if (fixture) await clearInventoryRows(fixture.admin, fixture.businessId); });
afterAll(async () => {
  if (!fixture) return;
  const f = fixture;
  fixture = undefined;
  await f.runtime.close();
  await clearInventoryRows(f.admin, f.businessId);
  await f.admin.sql`delete from public.businesses where id = ${f.businessId}::uuid`;
  await f.admin.sql`delete from auth.users where id in (${f.ownerActor}::uuid, ${f.managerActor}::uuid)`;
  await f.admin.sql.unsafe(`drop role if exists ${f.runtimeRoleName}`);
  await f.admin.close();
});

describe("Standalone inventory commands PG17 scoped execution and idempotent replay", () => {
  it("activates inventory.adjust-stock inside scope, restores ambient marker outside, and replays idempotently", async () => {
    const f = activeFixture();
    const probes: string[] = [];
    const nested = await runInAmbientScope(f, probes);
    const txMgr = new DrizzleTransactionManager(f.runtime);
    const pooled = await txMgr.withinActorTransaction(f.managerActor, readMarker);
    const conflict = await captureError(() => buildCommands(f.managerContext, txMgr).adjust.execute({
      businessId: f.businessId, locationId: f.locationId, productId: f.productA, quantityDelta: BigInt(99), idempotencyKey: "a4-adj-1",
    }));
    expect(nested.replay).toEqual(nested.first);
    expect([probes, nested.afterMarker, pooled]).toEqual([[ADJUST_STOCK_OPERATION_NAMESPACE, ADJUST_STOCK_OPERATION_NAMESPACE], "inventory.receive-stock", ""]);
    expect(describeConflict(conflict)).toEqual({ code: "IDEMPOTENCY_CONFLICT", isRepoCause: true });
  });

  it("activates typed reservation scopes across Reserve, Release, Consume, and ReserveBundle with replay and clean marker exit", async () => {
    const f = activeFixture();
    const probes: string[] = [];
    const txMgr = new DrizzleTransactionManager(f.runtime);
    const cmds = buildCommands(f.managerContext, txMgr, createProbingFactory(probes));
    await cmds.adjust.execute({ businessId: f.businessId, locationId: f.locationId, productId: f.productA, quantityDelta: BigInt(10), idempotencyKey: "seed-a" });
    await cmds.adjust.execute({ businessId: f.businessId, locationId: f.locationId, productId: f.productB, quantityDelta: BigInt(10), idempotencyKey: "seed-b" });
    const res1 = await cmds.reserve.execute({ businessId: f.businessId, locationId: f.locationId, productId: f.productA, quantity: BigInt(3), sourceNamespace: "orders", sourceReference: "o-1", idempotencyKey: "r-1" });
    const res1Replay = await cmds.reserve.execute({ businessId: f.businessId, locationId: f.locationId, productId: f.productA, quantity: BigInt(3), sourceNamespace: "orders", sourceReference: "o-1", idempotencyKey: "r-1" });
    const rel1 = await cmds.release.execute({ businessId: f.businessId, locationId: f.locationId, reservationId: res1.reservationId, idempotencyKey: "rel-1" });
    const res2 = await cmds.reserve.execute({ businessId: f.businessId, locationId: f.locationId, productId: f.productA, quantity: BigInt(2), sourceNamespace: "orders", sourceReference: "o-2", idempotencyKey: "r-2" });
    const con2 = await cmds.consume.execute({ businessId: f.businessId, locationId: f.locationId, reservationId: res2.reservationId, idempotencyKey: "con-2" });
    const bun = await cmds.reserveBundle.execute({ businessId: f.businessId, locationId: f.locationId, bundleId: f.bundleId, quantity: BigInt(2), sourceNamespace: "orders", sourceReference: "b-1", idempotencyKey: "bun-1" });
    const pooled = await txMgr.withinActorTransaction(f.managerActor, readMarker);

    expect(res1Replay).toEqual(res1);
    expect([rel1.status, con2.status, con2.onHandQuantity, bun.componentReservations.length, pooled]).toEqual(["RELEASED", "CONSUMED", BigInt(8), 2, ""]);
    expect(probes).toEqual([
      ADJUST_STOCK_OPERATION_NAMESPACE, ADJUST_STOCK_OPERATION_NAMESPACE,
      RESERVE_STOCK_OPERATION_NAMESPACE, RESERVE_STOCK_OPERATION_NAMESPACE,
      RELEASE_STOCK_OPERATION_NAMESPACE, RESERVE_STOCK_OPERATION_NAMESPACE,
      CONSUME_STOCK_OPERATION_NAMESPACE, RESERVE_BUNDLE_OPERATION_NAMESPACE,
    ]);
  });
});

describe("Standalone inventory commands PG17 scope violation and commit-phase rollback", () => {
  it("rolls back and preserves OVERLAPPING_SCOPE cause when outer transaction handle is misused", async () => {
    const f = activeFixture();
    const adjErr = await runOuterHandleMisuse(f, (c) => c.adjust.execute({ businessId: f.businessId, locationId: f.locationId, productId: f.productA, quantityDelta: BigInt(5), idempotencyKey: "misuse-adj" }));
    const resErr = await runOuterHandleMisuse(f, (c) => c.reserve.execute({ businessId: f.businessId, locationId: f.locationId, productId: f.productA, quantity: BigInt(1), sourceNamespace: "orders", sourceReference: "o-m", idempotencyKey: "misuse-res" }));
    expect(describeScope(adjErr)).toEqual({ kind: "AdjustStockError", code: "PERSISTENCE_FAILED", scopeCode: "OVERLAPPING_SCOPE", isCommit: false });
    expect(describeScope(resErr)).toEqual({ kind: "StockReservationError", code: "PERSISTENCE_FAILED", scopeCode: "OVERLAPPING_SCOPE", isCommit: false });
    expect(await readCounts(f.admin, f.businessId)).toEqual({ positions: 0, movements: 0, reservations: 0, outbox: 0, idempotency: 0 });
  });

  it("rolls back deferred 4G commit-phase 23514 failures with TransactionCommitError cause and succeeds on clean retry", async () => {
    const f = activeFixture();
    const txMgr = new DrizzleTransactionManager(f.runtime);
    const brokenCmds = buildCommands(f.managerContext, txMgr, createMovementOmittedFactory());
    const cleanCmds = buildCommands(f.managerContext, txMgr);

    const adjCommitErr = await captureError(() => brokenCmds.adjust.execute({ businessId: f.businessId, locationId: f.locationId, productId: f.productA, quantityDelta: BigInt(8), idempotencyKey: "retry-adj-4g" }));
    expect(describeCommit(adjCommitErr)).toEqual({ kind: "AdjustStockError", code: "INVALID_STATE", phase: "commit", reason: "INVALID_STATE", sqlState: "23514" });
    expect(await readCounts(f.admin, f.businessId)).toEqual({ positions: 0, movements: 0, reservations: 0, outbox: 0, idempotency: 0 });

    const adjRetried = await cleanCmds.adjust.execute({ businessId: f.businessId, locationId: f.locationId, productId: f.productA, quantityDelta: BigInt(8), idempotencyKey: "retry-adj-4g" });
    const res = await cleanCmds.reserve.execute({ businessId: f.businessId, locationId: f.locationId, productId: f.productA, quantity: BigInt(3), sourceNamespace: "orders", sourceReference: "o-4g", idempotencyKey: "res-4g" });
    const brokenConsumeCmds = buildCommands(f.managerContext, txMgr, createMovementOmittedFactory(adjRetried.stockMovementId));
    const conCommitErr = await captureError(() => brokenConsumeCmds.consume.execute({ businessId: f.businessId, locationId: f.locationId, reservationId: res.reservationId, idempotencyKey: "retry-con-4g" }));
    expect(describeCommit(conCommitErr)).toEqual({ kind: "StockReservationError", code: "INVALID_STATE", phase: "commit", reason: "INVALID_STATE", sqlState: "23514" });
    expect(await readCounts(f.admin, f.businessId)).toEqual({ positions: 1, movements: 1, reservations: 1, outbox: 2, idempotency: 2 });

    const conRetried = await cleanCmds.consume.execute({ businessId: f.businessId, locationId: f.locationId, reservationId: res.reservationId, idempotencyKey: "retry-con-4g" });
    expect([adjRetried.onHandQuantity, conRetried.status, conRetried.onHandQuantity, conRetried.reservedQuantity]).toEqual([BigInt(8), "CONSUMED", BigInt(5), BigInt(0)]);
    expect(await readCounts(f.admin, f.businessId)).toEqual({ positions: 1, movements: 2, reservations: 1, outbox: 3, idempotency: 3 });
  });
});
