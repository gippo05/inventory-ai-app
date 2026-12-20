import { describe, expect, it } from "vitest";

import {
  asBundleId,
  asProductId,
  type BundleView,
  type CatalogRepository,
  type CatalogRepositoryFactory,
  type ProductView,
} from "../../src/modules/catalog";
import {
  ADJUST_STOCK_OPERATION_NAMESPACE,
  AdjustStock,
  CONSUME_STOCK_OPERATION_NAMESPACE,
  ConsumeStock,
  RELEASE_STOCK_OPERATION_NAMESPACE,
  RESERVE_BUNDLE_OPERATION_NAMESPACE,
  RESERVE_STOCK_OPERATION_NAMESPACE,
  ReleaseStock,
  ReserveBundleStock,
  ReserveStock,
  asInventoryPositionId,
  asStockMovementId,
  asStockReservationId,
  type AppendOutboxEventInput,
  type AppendStockMovementInput,
  type ClaimIdempotencyInput,
  type CreateReservationInput,
  type FindReservationBySourceInput,
  type IdempotencyClaim,
  type IdempotencyRecord,
  type InventoryPositionRecord,
  type StockReservationRecord,
  type StockReservationRepository,
  type StockReservationRepositoryFactory,
} from "../../src/modules/inventory";
import type { ExecutionContext } from "../../src/shared/primitives/execution-context";
import { asActorId, asBusinessId, asLocationId, asMembershipId } from "../../src/shared/primitives/identifiers";
import type { TransactionContext, TransactionManager, TransactionOperation } from "../../src/shared/primitives/transaction";

const actorId = asActorId("00000000-0000-4000-8000-000000000201");
const businessId = asBusinessId("00000000-0000-4000-8000-000000000202");
const locationId = asLocationId("00000000-0000-4000-8000-000000000203");
const membershipId = asMembershipId("00000000-0000-4000-8000-000000000204");
const productA = asProductId("00000000-0000-4000-8000-000000000210");
const productB = asProductId("00000000-0000-4000-8000-000000000211");
const bundleId = asBundleId("00000000-0000-4000-8000-000000000212");
const positionA = asInventoryPositionId("00000000-0000-4000-8000-000000000213");
const positionB = asInventoryPositionId("00000000-0000-4000-8000-000000000214");
const movementId = asStockMovementId("00000000-0000-4000-8000-000000000215");
const reservationA = asStockReservationId("00000000-0000-4000-8000-000000000216");
const reservationB = asStockReservationId("00000000-0000-4000-8000-000000000217");

const managerContext: ExecutionContext = { actorId, businessId, locationId, membershipId, role: "MANAGER" };
const unused = () => Promise.reject(new Error("Unused repository method"));

interface ScopedBinding {
  readonly operation: TransactionOperation;
  readonly parent: TransactionContext;
  readonly context: TransactionContext;
}

interface ScopeTxState {
  withinTransactionCalls: number;
  withinActorCalls: number;
  readonly rawQueries: string[];
  readonly enteredOperations: TransactionOperation[];
  readonly outerTransactions: TransactionContext[];
  readonly scopedTransactions: ScopedBinding[];
}

function makeProduct(id: typeof productA, sku: string): ProductView {
  return {
    id, businessId, sku, name: sku, category: "General", status: "ACTIVE",
    currentCost: null, currentRetailPrice: null, currentTechnicianPrice: null, archivedAt: null, images: [],
  };
}

const activeBundle: BundleView = {
  id: bundleId, businessId, sku: "KIT-1", name: "Starter Kit", status: "ACTIVE",
  currentRetailPrice: null, currentTechnicianPrice: null, archivedAt: null,
  components: [{ productId: productB, requiredQuantity: BigInt(1) }, { productId: productA, requiredQuantity: BigInt(2) }],
};

function createStrictScopeTransactions() {
  const state: ScopeTxState = {
    withinTransactionCalls: 0, withinActorCalls: 0, rawQueries: [],
    enteredOperations: [], outerTransactions: [], scopedTransactions: [],
  };
  const executeTx = <T>(work: (tx: TransactionContext) => Promise<T>): Promise<T> => {
    const outerTx: TransactionContext = {
      kind: "transaction", driver: { tag: "outer" },
      query: (statement) => {
        state.rawQueries.push(`outer:${statement}`);
        return Promise.reject(new Error(`Unexpected raw query on outer transaction: ${statement}`));
      },
      withOperationScope: (operation, scopedWork) => {
        state.enteredOperations.push(operation);
        const scopedTx: TransactionContext = {
          kind: "transaction", driver: { tag: "scoped", operation },
          query: (statement) => {
            state.rawQueries.push(`scoped:${statement}`);
            return Promise.reject(new Error(`Unexpected raw query on scoped transaction: ${statement}`));
          },
          withOperationScope: () => Promise.reject(new Error("Unexpected nested scope")),
        };
        state.scopedTransactions.push({ operation, parent: outerTx, context: scopedTx });
        return scopedWork(scopedTx);
      },
    };
    state.outerTransactions.push(outerTx);
    return work(outerTx);
  };
  const manager: TransactionManager = {
    withinTransaction: (work) => { state.withinTransactionCalls += 1; return executeTx(work); },
    withinActorTransaction: (_actor, work) => { state.withinActorCalls += 1; return executeTx(work); },
  };
  return { manager, state };
}

function createCatalogRepository(): CatalogRepository {
  const products = new Map([[productA, makeProduct(productA, "SKU-A")], [productB, makeProduct(productB, "SKU-B")]]);
  return {
    createProduct: unused, lockProduct: unused, lockProductForCommerce: unused, updateProduct: unused,
    archiveProduct: unused, createBundle: unused, lockBundle: unused, lockBundleForCommerce: unused,
    updateBundle: unused, archiveBundle: unused, replaceBundleComponents: unused, listProducts: unused,
    listBundles: unused, listPriceHistory: unused,
    getProduct: (_biz, id) => Promise.resolve(products.get(id) ?? null),
    getBundle: (_biz, id) => Promise.resolve(id === bundleId ? activeBundle : null),
  };
}

interface RepoState {
  readonly positions: Map<typeof productA, InventoryPositionRecord>;
  readonly reservations: Map<typeof reservationA, StockReservationRecord>;
  readonly lockedProducts: string[];
  readonly movements: AppendStockMovementInput[];
  readonly outbox: AppendOutboxEventInput[];
  readonly idempotency: Map<string, { readonly id: string; readonly requestFingerprint: string; outcome: IdempotencyRecord["outcome"] }>;
  nextReservation: number;
}

function makeInitialRepoState(): RepoState {
  return {
    positions: new Map([
      [productA, { id: positionA, state: { businessId, locationId, productId: productA, onHandQuantity: BigInt(10), reservedQuantity: BigInt(0) } }],
      [productB, { id: positionB, state: { businessId, locationId, productId: productB, onHandQuantity: BigInt(10), reservedQuantity: BigInt(0) } }],
    ]),
    reservations: new Map(), lockedProducts: [], movements: [], outbox: [], idempotency: new Map(), nextReservation: 0,
  };
}

function createIdempotencyHandlers(state: RepoState) {
  return {
    claimIdempotency: (input: ClaimIdempotencyInput): Promise<IdempotencyClaim> => {
      const key = `${input.operationNamespace}:${input.idempotencyKey}`;
      const existing = state.idempotency.get(key);
      if (existing?.outcome) return Promise.resolve({ kind: "COMMITTED", record: existing });
      const recordId = `idem-${state.idempotency.size + 1}`;
      state.idempotency.set(key, { id: recordId, requestFingerprint: input.requestFingerprint, outcome: null });
      return Promise.resolve({ kind: "CLAIMED", recordId });
    },
    completeIdempotency: (recordId: string, outcome: IdempotencyRecord["outcome"]): Promise<void> => {
      for (const entry of state.idempotency.values()) {
        if (entry.id === recordId) entry.outcome = outcome;
      }
      return Promise.resolve();
    },
  };
}

function createRecordingInventory(state: RepoState): StockReservationRepository {
  const resIds = [reservationA, reservationB];
  const { claimIdempotency, completeIdempotency } = createIdempotencyHandlers(state);
  return {
    claimIdempotency,
    completeIdempotency,
    lockOrCreatePosition: (input) => {
      state.lockedProducts.push(input.productId);
      const pos = state.positions.get(input.productId);
      if (!pos) return Promise.reject(new Error("Missing position fixture"));
      return Promise.resolve(pos);
    },
    savePosition: (record) => { state.positions.set(record.state.productId, record); return Promise.resolve(); },
    appendStockMovement: (input) => { state.movements.push(input); return Promise.resolve(movementId); },
    appendOutboxEvent: (input) => { state.outbox.push(input); return Promise.resolve(); },
    findReservationBySource: (input: FindReservationBySourceInput) => {
      for (const rec of state.reservations.values()) {
        if (rec.sourceNamespace === input.sourceNamespace && rec.sourceReference === input.sourceReference && rec.sourceLineReference === input.sourceLineReference) {
          return Promise.resolve(rec);
        }
      }
      return Promise.resolve(null);
    },
    lockReservationsBySource: () => Promise.resolve([...state.reservations.values()]),
    createReservation: (input: CreateReservationInput) => {
      const id = resIds[state.nextReservation] ?? asStockReservationId(`00000000-0000-4000-8000-0000000009${state.nextReservation}`);
      state.nextReservation += 1;
      const record: StockReservationRecord = { ...input, id, status: "ACTIVE", consumedStockMovementId: null };
      state.reservations.set(id, record);
      return Promise.resolve({ created: true, record });
    },
    lockReservation: (_biz, id) => Promise.resolve(state.reservations.get(id) ?? null),
    updateReservationStatus: (_biz, id, status, consumedStockMovementId) => {
      const existing = state.reservations.get(id);
      if (!existing) return Promise.reject(new Error("Missing reservation"));
      const updated: StockReservationRecord = { ...existing, status, consumedStockMovementId };
      state.reservations.set(id, updated);
      return Promise.resolve(updated);
    },
  };
}

function createHarness() {
  const tx = createStrictScopeTransactions();
  const repoState = makeInitialRepoState();
  const invRepo = createRecordingInventory(repoState);
  const catRepo = createCatalogRepository();
  const invBound: TransactionContext[] = [];
  const catBound: TransactionContext[] = [];
  const invFactory: StockReservationRepositoryFactory = { forTransaction: (ctx) => { invBound.push(ctx); return invRepo; } };
  const catFactory: CatalogRepositoryFactory = { forTransaction: (ctx) => { catBound.push(ctx); return catRepo; } };
  const ctxProvider = { getExecutionContext: () => Promise.resolve(managerContext) };
  return {
    tx: tx.state, repoState, invBound, catBound,
    adjust: new AdjustStock(ctxProvider, tx.manager, invFactory, catFactory),
    reserve: new ReserveStock(ctxProvider, tx.manager, invFactory, catFactory),
    reserveBundle: new ReserveBundleStock(ctxProvider, tx.manager, invFactory, catFactory),
    release: new ReleaseStock(ctxProvider, tx.manager, invFactory),
    consume: new ConsumeStock(ctxProvider, tx.manager, invFactory),
  };
}

function assertScopedBinding(tx: ScopeTxState, index: number, expectedOp: TransactionOperation, bound: readonly TransactionContext[]) {
  const outer = tx.outerTransactions[index]!;
  const scoped = tx.scopedTransactions[index]!;
  expect(scoped.operation).toBe(expectedOp);
  expect(scoped.parent).toBe(outer);
  expect(scoped.context).not.toBe(outer);
  for (const handle of bound) expect(handle).toBe(scoped.context);
}

describe("AdjustStock typed operation scope", () => {
  it("scopes inventory.adjust-stock with zero raw SQL, binds scoped repos, and replays idempotently", async () => {
    const h = createHarness();
    const cmd = { businessId, locationId, productId: productA, quantityDelta: BigInt(5), idempotencyKey: "adj-1" };
    const first = await h.adjust.execute(cmd);
    expect([first.operationNamespace, first.onHandQuantity, first.availableQuantity]).toEqual([ADJUST_STOCK_OPERATION_NAMESPACE, BigInt(15), BigInt(15)]);
    expect([h.tx.withinActorCalls, h.tx.withinTransactionCalls, h.tx.rawQueries]).toEqual([1, 0, []]);
    expect(h.tx.enteredOperations).toEqual([ADJUST_STOCK_OPERATION_NAMESPACE]);
    assertScopedBinding(h.tx, 0, ADJUST_STOCK_OPERATION_NAMESPACE, [h.invBound[0]!, h.catBound[0]!]);
    const replay = await h.adjust.execute(cmd);
    expect(replay).toEqual(first);
    expect(h.repoState.movements).toHaveLength(1);
    expect(h.tx.rawQueries).toEqual([]);
  });
});

describe("Stock reservation commands typed operation scopes", () => {
  it("scopes ReserveStock, ReleaseStock, and ConsumeStock with exact namespaces and distinct scoped handles", async () => {
    const h = createHarness();
    const res1 = await h.reserve.execute({ businessId, locationId, productId: productA, quantity: BigInt(3), sourceNamespace: "orders", sourceReference: "ord-1", idempotencyKey: "res-1" });
    const rel1 = await h.release.execute({ businessId, locationId, reservationId: res1.reservationId, idempotencyKey: "rel-1" });
    const res2 = await h.reserve.execute({ businessId, locationId, productId: productA, quantity: BigInt(2), sourceNamespace: "orders", sourceReference: "ord-2", idempotencyKey: "res-2" });
    const con2 = await h.consume.execute({ businessId, locationId, reservationId: res2.reservationId, idempotencyKey: "con-2" });

    expect([res1.status, rel1.status, con2.status]).toEqual(["ACTIVE", "RELEASED", "CONSUMED"]);
    expect([h.tx.withinActorCalls, h.tx.withinTransactionCalls, h.tx.rawQueries]).toEqual([4, 0, []]);
    expect(h.tx.enteredOperations).toEqual([
      RESERVE_STOCK_OPERATION_NAMESPACE, RELEASE_STOCK_OPERATION_NAMESPACE,
      RESERVE_STOCK_OPERATION_NAMESPACE, CONSUME_STOCK_OPERATION_NAMESPACE,
    ]);
    assertScopedBinding(h.tx, 0, RESERVE_STOCK_OPERATION_NAMESPACE, [h.invBound[0]!, h.catBound[0]!]);
    assertScopedBinding(h.tx, 1, RELEASE_STOCK_OPERATION_NAMESPACE, [h.invBound[1]!]);
    assertScopedBinding(h.tx, 2, RESERVE_STOCK_OPERATION_NAMESPACE, [h.invBound[2]!, h.catBound[1]!]);
    assertScopedBinding(h.tx, 3, CONSUME_STOCK_OPERATION_NAMESPACE, [h.invBound[3]!]);
  });

  it("scopes ReserveBundleStock with deterministic product lock ordering and distinct scoped handles", async () => {
    const h = createHarness();
    const res = await h.reserveBundle.execute({
      businessId, locationId, bundleId, quantity: BigInt(2),
      sourceNamespace: "orders", sourceReference: "bundle-ord-1", idempotencyKey: "res-bundle-1",
    });
    expect(res.operationNamespace).toBe(RESERVE_BUNDLE_OPERATION_NAMESPACE);
    expect(h.repoState.lockedProducts).toEqual([productA, productB]);
    expect([h.tx.withinActorCalls, h.tx.withinTransactionCalls, h.tx.rawQueries]).toEqual([1, 0, []]);
    expect(h.tx.enteredOperations).toEqual([RESERVE_BUNDLE_OPERATION_NAMESPACE]);
    assertScopedBinding(h.tx, 0, RESERVE_BUNDLE_OPERATION_NAMESPACE, [h.invBound[0]!, h.catBound[0]!]);
  });
});
