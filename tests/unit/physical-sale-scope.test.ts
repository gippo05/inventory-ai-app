import { describe, expect, it } from "vitest";

import {
  asBundleId, asProductId, type CatalogCommerceBundleTarget, type CatalogCommerceProductTarget,
  type CatalogCommerceReader, type CatalogCommerceReaderFactory,
} from "../../src/modules/catalog";
import {
  FULFILL_AVAILABLE_OPERATION_MARKER, TransactionBoundInventoryCommerceWriterFactory,
  asInventoryPositionId, asStockMovementId, type AppendStockMovementInput,
  type InventoryCommerceWriterFactory, type InventoryRepository, type InventoryRepositoryFactory,
} from "../../src/modules/inventory";
import {
  COMPLETE_PHYSICAL_SALE_OPERATION_NAMESPACE, CompletePhysicalSale, type CompletePhysicalSaleCommand,
  type SalesIdempotencyClaim, type SalesRepository, type SalesRepositoryFactory,
} from "../../src/modules/sales";
import type { Clock } from "../../src/shared/primitives/clock";
import type { ExecutionContext } from "../../src/shared/primitives/execution-context";
import { asActorId, asBusinessId, asLocationId, asMembershipId } from "../../src/shared/primitives/identifiers";
import { Money } from "../../src/shared/primitives/money";
import type { TransactionContext, TransactionManager, TransactionOperation } from "../../src/shared/primitives/transaction";

const actorId = asActorId("00000000-0000-4000-8000-000000000201");
const businessId = asBusinessId("00000000-0000-4000-8000-000000000202");
const locationId = asLocationId("00000000-0000-4000-8000-000000000203");
const membershipId = asMembershipId("00000000-0000-4000-8000-000000000204");
const productA = asProductId("00000000-0000-4000-8000-000000000210");
const productB = asProductId("00000000-0000-4000-8000-000000000211");
const bundleId = asBundleId("00000000-0000-4000-8000-000000000212");
const positionId = asInventoryPositionId("00000000-0000-4000-8000-000000000213");
const movementId = asStockMovementId("00000000-0000-4000-8000-000000000214");
const claimRecordId = "00000000-0000-4000-8000-000000000215";
const fixedClock: Clock = { now: () => new Date("2026-12-20T10:00:00.000Z") };
const php = (minor: number) => Money.fromMinorUnits(BigInt(minor), "PHP");
const cashierContext: ExecutionContext = { actorId, businessId, locationId, membershipId, role: "CASHIER" };
const unused = () => Promise.reject(new Error("Unused"));

interface RecordedScope {
  readonly operation: TransactionOperation;
  readonly parent: TransactionContext;
  readonly context: TransactionContext;
}

interface NestedScopeTxState {
  withinActorCalls: number;
  withinTransactionCalls: number;
  readonly rawQueries: string[];
  readonly enteredOperations: TransactionOperation[];
  readonly outerTransactions: TransactionContext[];
  readonly scopedTransactions: RecordedScope[];
}

function makeRecordingContext(label: string, state: NestedScopeTxState, events: string[]): TransactionContext {
  const ctx: TransactionContext = {
    kind: "transaction",
    driver: { label },
    query(statement) {
      state.rawQueries.push(statement);
      events.push(`raw:${statement}`);
      return Promise.resolve([]);
    },
    async withOperationScope<T>(operation: TransactionOperation, work: (scoped: TransactionContext) => Promise<T>): Promise<T> {
      const scoped = makeRecordingContext(`${label}>${operation}`, state, events);
      state.enteredOperations.push(operation);
      state.scopedTransactions.push({ operation, parent: ctx, context: scoped });
      events.push(`scope:enter:${operation}`);
      try {
        return await work(scoped);
      } finally {
        events.push(`scope:exit:${operation}`);
      }
    },
  };
  return ctx;
}

function createNestedScopeTransactionManager(events: string[]) {
  const state: NestedScopeTxState = {
    withinActorCalls: 0, withinTransactionCalls: 0, rawQueries: [],
    enteredOperations: [], outerTransactions: [], scopedTransactions: [],
  };
  const manager: TransactionManager = {
    withinTransaction() {
      state.withinTransactionCalls += 1;
      return Promise.reject(new Error("Expected withinActorTransaction"));
    },
    async withinActorTransaction<T>(actor: typeof actorId, work: (tx: TransactionContext) => Promise<T>): Promise<T> {
      expect(actor).toBe(actorId);
      state.withinActorCalls += 1;
      const outer = makeRecordingContext(`outer-${state.withinActorCalls}`, state, events);
      state.outerTransactions.push(outer);
      events.push("tx:begin");
      const result = await work(outer);
      events.push("tx:commit");
      return result;
    },
  };
  return { manager, state, makeContext: (label: string) => makeRecordingContext(label, state, events) };
}

function createRecordingSalesRepository(events: string[]): SalesRepository {
  const committed = new Map<string, { readonly fingerprint: string; readonly outcome: unknown }>();
  const pending = new Map<string, { readonly key: string; readonly fingerprint: string }>();
  return {
    claimIdempotency(input): Promise<SalesIdempotencyClaim> {
      events.push("sales:claim");
      const saved = committed.get(input.idempotencyKey);
      if (saved) {
        return Promise.resolve({
          kind: "COMMITTED",
          record: { id: claimRecordId, requestFingerprint: saved.fingerprint, outcome: saved.outcome },
        });
      }
      pending.set(claimRecordId, { key: input.idempotencyKey, fingerprint: input.requestFingerprint });
      return Promise.resolve({ kind: "CLAIMED", recordId: claimRecordId });
    },
    completeIdempotency(recordId, outcome) {
      events.push("sales:completeIdempotency");
      const claim = pending.get(recordId);
      if (claim) committed.set(claim.key, { fingerprint: claim.fingerprint, outcome });
      return Promise.resolve();
    },
    createOrder() { events.push("sales:createOrder"); return Promise.resolve(); },
    createOrderItems() { events.push("sales:createOrderItems"); return Promise.resolve(); },
    createPayments() { events.push("sales:createPayments"); return Promise.resolve(); },
    appendOutboxEvent() { events.push("sales:outbox"); return Promise.resolve(); },
    lockOrderForWholesale: unused,
    listOrderPayments: unused,
    markWholesaleFulfilled: unused,
    markWholesaleCancelled: unused,
  };
}

function createRecordingCatalogReader(events: string[]): CatalogCommerceReader {
  const targetA: CatalogCommerceProductTarget = {
    targetType: "PRODUCT", productId: productA, businessId, sku: "SKU-A", name: "Item A",
    currentRetailPrice: php(500), currentTechnicianPrice: php(400), currentCost: php(200),
  };
  const targetB: CatalogCommerceProductTarget = {
    targetType: "PRODUCT", productId: productB, businessId, sku: "SKU-B", name: "Item B",
    currentRetailPrice: php(300), currentTechnicianPrice: php(250), currentCost: php(100),
  };
  const bundle: CatalogCommerceBundleTarget = {
    targetType: "BUNDLE", bundleId, businessId, sku: "KIT-1", name: "Bundle Kit",
    currentRetailPrice: php(1000), currentTechnicianPrice: php(900), currentCost: null,
    components: [{ productId: productB, requiredQuantity: BigInt(1) }, { productId: productA, requiredQuantity: BigInt(2) }],
  };
  const productMap = new Map<string, CatalogCommerceProductTarget>([[productA, targetA], [productB, targetB]]);
  return {
    resolveBundle(_biz, id) { events.push(`catalog:resolveBundle:${id}`); return Promise.resolve(id === bundleId ? bundle : null); },
    resolveProduct(_biz, id) { events.push(`catalog:resolveProduct:${id}`); return Promise.resolve(productMap.get(id) ?? null); },
    resolvePrice: unused,
  };
}

function createRecordingInventoryRepository(events: string[]) {
  const lockedProducts: string[] = [];
  const movements: AppendStockMovementInput[] = [];
  const repository: InventoryRepository = {
    claimIdempotency: unused, completeIdempotency: unused, appendOutboxEvent: unused,
    lockOrCreatePosition(state) {
      lockedProducts.push(state.productId);
      events.push(`inventory:lock:${state.productId}`);
      return Promise.resolve({ id: positionId, state: { ...state, onHandQuantity: BigInt(20), reservedQuantity: BigInt(0) } });
    },
    savePosition(position) { events.push(`inventory:save:${position.state.productId}`); return Promise.resolve(); },
    appendStockMovement(input) {
      events.push(`inventory:movement:${input.productId}`);
      movements.push(input);
      return Promise.resolve(movementId);
    },
  };
  return { repository, lockedProducts, movements };
}

function createHarness() {
  const events: string[] = [];
  const tx = createNestedScopeTransactionManager(events);
  const salesRepo = createRecordingSalesRepository(events);
  const catalogReader = createRecordingCatalogReader(events);
  const inventory = createRecordingInventoryRepository(events);
  const salesBound: TransactionContext[] = [];
  const catalogBound: TransactionContext[] = [];
  const writerBound: TransactionContext[] = [];
  const inventoryBound: TransactionContext[] = [];
  const salesFactory: SalesRepositoryFactory = { forTransaction: (ctx) => { salesBound.push(ctx); return salesRepo; } };
  const catalogFactory: CatalogCommerceReaderFactory = { forTransaction: (ctx) => { catalogBound.push(ctx); return catalogReader; } };
  const inventoryFactory: InventoryRepositoryFactory = { forTransaction: (ctx) => { inventoryBound.push(ctx); return inventory.repository; } };
  const baseWriter = new TransactionBoundInventoryCommerceWriterFactory(inventoryFactory);
  const writerFactory: InventoryCommerceWriterFactory = { forTransaction: (ctx) => { writerBound.push(ctx); return baseWriter.forTransaction(ctx); } };
  const command = new CompletePhysicalSale(
    { getExecutionContext: () => Promise.resolve(cashierContext) }, tx.manager, salesFactory, catalogFactory, writerFactory, fixedClock,
  );
  return { events, tx, inventory, salesBound, catalogBound, writerBound, inventoryBound, command };
}

function saleCommand(idempotencyKey: string): CompletePhysicalSaleCommand {
  return {
    idempotencyKey,
    lines: [
      { targetType: "BUNDLE", targetId: bundleId, quantity: BigInt(1), selectedPriceTier: "RETAIL", expectedBaseUnitPrice: php(1000) },
      { targetType: "PRODUCT", targetId: productB, quantity: BigInt(1), selectedPriceTier: "RETAIL", expectedBaseUnitPrice: php(300) },
    ],
    payments: [{ method: "CASH", amount: php(1300), externalReference: null }],
  };
}

async function runNestedSaleAndReplay() {
  const h = createHarness();
  const cmd = saleCommand("sale-scope-001");
  const first = await h.command.execute(cmd);
  const firstSnapshot = {
    withinActorCalls: h.tx.state.withinActorCalls,
    withinTransactionCalls: h.tx.state.withinTransactionCalls,
    rawQueries: [...h.tx.state.rawQueries],
    enteredOperations: [...h.tx.state.enteredOperations],
    outerTx: h.tx.state.outerTransactions[0]!,
    salesScope: h.tx.state.scopedTransactions[0]!,
    inventoryScope: h.tx.state.scopedTransactions[1]!,
    salesBound: [...h.salesBound],
    catalogBound: [...h.catalogBound],
    writerBound: [...h.writerBound],
    inventoryBound: [...h.inventoryBound],
    events: [...h.events],
  };
  const replay = await h.command.execute(cmd);
  return { h, first, firstSnapshot, replay };
}

describe("CompletePhysicalSale nested transaction scope", () => {
  it("nests sales -> inventory scopes with exact parent identity, distinct bindings, 0 raw SQL, and exact lifecycle ordering", async () => {
    const { h, first, firstSnapshot, replay } = await runNestedSaleAndReplay();
    expect([firstSnapshot.withinActorCalls, firstSnapshot.withinTransactionCalls, firstSnapshot.rawQueries]).toEqual([1, 0, []]);
    expect(firstSnapshot.enteredOperations).toEqual([COMPLETE_PHYSICAL_SALE_OPERATION_NAMESPACE, FULFILL_AVAILABLE_OPERATION_MARKER]);
    expect(firstSnapshot.salesScope.parent).toBe(firstSnapshot.outerTx);
    expect(firstSnapshot.inventoryScope.parent).toBe(firstSnapshot.salesScope.context);
    expect(firstSnapshot.salesScope.context).not.toBe(firstSnapshot.outerTx);
    expect(firstSnapshot.inventoryScope.context).not.toBe(firstSnapshot.salesScope.context);
    expect(firstSnapshot.inventoryScope.context).not.toBe(firstSnapshot.outerTx);
    expect(firstSnapshot.salesBound).toHaveLength(1);
    expect(firstSnapshot.salesBound[0]).toBe(firstSnapshot.salesScope.context);
    expect(firstSnapshot.catalogBound[0]).toBe(firstSnapshot.salesScope.context);
    expect(firstSnapshot.writerBound[0]).toBe(firstSnapshot.salesScope.context);
    expect(firstSnapshot.inventoryBound[0]).toBe(firstSnapshot.inventoryScope.context);
    expect(h.inventory.lockedProducts).toEqual([productA, productB]);
    expect(h.inventory.movements.map((m) => [m.productId, m.quantityDelta])).toEqual([[productA, BigInt(-2)], [productB, BigInt(-2)]]);
    expect(firstSnapshot.events).toEqual([
      "tx:begin", `scope:enter:${COMPLETE_PHYSICAL_SALE_OPERATION_NAMESPACE}`, "sales:claim",
      `catalog:resolveBundle:${bundleId}`, `catalog:resolveProduct:${productA}`, `catalog:resolveProduct:${productB}`,
      "sales:createOrder", "sales:createOrderItems", "sales:createPayments",
      `scope:enter:${FULFILL_AVAILABLE_OPERATION_MARKER}`, `inventory:lock:${productA}`, `inventory:lock:${productB}`,
      `inventory:save:${productA}`, `inventory:movement:${productA}`, `inventory:save:${productB}`, `inventory:movement:${productB}`,
      `scope:exit:${FULFILL_AVAILABLE_OPERATION_MARKER}`, "sales:outbox", "sales:completeIdempotency",
      `scope:exit:${COMPLETE_PHYSICAL_SALE_OPERATION_NAMESPACE}`, "tx:commit",
    ]);
    expect(replay).toEqual(first);
    expect(h.tx.state.enteredOperations).toEqual([
      COMPLETE_PHYSICAL_SALE_OPERATION_NAMESPACE, FULFILL_AVAILABLE_OPERATION_MARKER, COMPLETE_PHYSICAL_SALE_OPERATION_NAMESPACE,
    ]);
    expect(h.salesBound[1]).toBe(h.tx.state.scopedTransactions[2]!.context);
    expect([h.writerBound.length, h.inventoryBound.length, h.tx.state.rawQueries.length]).toEqual([1, 1, 0]);
  });
});

describe("FulfillAvailable direct nested scope", () => {
  it("binds InventoryRepository to the nested scope handle on direct FulfillAvailable calls with 0 raw SQL", async () => {
    const events: string[] = [];
    const tx = createNestedScopeTransactionManager(events);
    const inventory = createRecordingInventoryRepository(events);
    const bound: TransactionContext[] = [];
    const writerFactory = new TransactionBoundInventoryCommerceWriterFactory({
      forTransaction: (ctx) => { bound.push(ctx); return inventory.repository; },
    });
    const callerTx = tx.makeContext("caller");
    const writer = writerFactory.forTransaction(callerTx);
    const fulfilled = await writer.fulfillAvailable({
      executionContext: cashierContext,
      demands: [{ productId: productB, quantity: BigInt(1) }, { productId: productA, quantity: BigInt(3) }, { productId: productB, quantity: BigInt(2) }],
      operationNamespace: COMPLETE_PHYSICAL_SALE_OPERATION_NAMESPACE,
      idempotencyKey: "direct-fulfill-001",
    });
    expect([tx.state.rawQueries, tx.state.enteredOperations, bound.length]).toEqual([[], [FULFILL_AVAILABLE_OPERATION_MARKER], 1]);
    expect(tx.state.scopedTransactions[0]!.parent).toBe(callerTx);
    expect(bound[0]).toBe(tx.state.scopedTransactions[0]!.context);
    expect(fulfilled.map((item) => [item.productId, item.quantity, item.onHandQuantity])).toEqual([
      [productA, BigInt(3), BigInt(17)], [productB, BigInt(3), BigInt(17)],
    ]);
  });
});
