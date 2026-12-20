import { describe, expect, it } from "vitest";

import {
  asBundleId, asProductId,
  type CatalogCommerceBundleTarget, type CatalogCommerceProductTarget, type CatalogCommerceReaderFactory,
} from "../../src/modules/catalog";
import {
  RESERVE_WHOLESALE_OPERATION_MARKER, TransactionBoundWholesaleInventoryCommerceWriterFactory,
  asInventoryPositionId, asStockReservationId,
  type StockReservationRecord, type StockReservationRepository, type StockReservationRepositoryFactory,
  type WholesaleInventoryCommerceWriterFactory,
} from "../../src/modules/inventory";
import {
  CREATE_WHOLESALE_ORDER_OPERATION_NAMESPACE, CreateWholesaleOrder,
  RECORD_ORDER_PAYMENT_OPERATION_NAMESPACE, RecordOrderPayment, asOrderId,
  type Order, type PaymentRecord, type SalesIdempotencyClaim, type SalesRepository, type SalesRepositoryFactory,
} from "../../src/modules/sales";
import type { ExecutionContext } from "../../src/shared/primitives/execution-context";
import { asActorId, asBusinessId, asLocationId, asMembershipId } from "../../src/shared/primitives/identifiers";
import { Money } from "../../src/shared/primitives/money";
import type { TransactionContext, TransactionManager, TransactionOperation } from "../../src/shared/primitives/transaction";

const actorId = asActorId("00000000-0000-4000-8000-000000000801");
const businessId = asBusinessId("00000000-0000-4000-8000-000000000802");
const locationId = asLocationId("00000000-0000-4000-8000-000000000803");
const membershipId = asMembershipId("00000000-0000-4000-8000-000000000804");
const orderId = asOrderId("00000000-0000-4000-8000-000000000805");
const productA = asProductId("00000000-0000-4000-8000-000000000810");
const productB = asProductId("00000000-0000-4000-8000-000000000811");
const bundleId = asBundleId("00000000-0000-4000-8000-000000000812");
const positionA = asInventoryPositionId("00000000-0000-4000-8000-000000000813");
const positionB = asInventoryPositionId("00000000-0000-4000-8000-000000000814");
const fixedClock = { now: () => new Date("2026-12-21T01:00:00.000Z") };
const managerContext: ExecutionContext = { actorId, businessId, locationId, membershipId, role: "MANAGER" };
const php = (minor: number | bigint) => Money.fromMinorUnits(BigInt(minor), "PHP");
const unused = () => Promise.reject(new Error("Unused"));

interface RecordedScope {
  readonly operation: TransactionOperation;
  readonly parent: TransactionContext;
  readonly context: TransactionContext;
}

interface ScopeTxState {
  withinActorCalls: number;
  withinTransactionCalls: number;
  readonly rawQueries: string[];
  readonly enteredOperations: TransactionOperation[];
  readonly outerTransactions: TransactionContext[];
  readonly scopedTransactions: RecordedScope[];
}

function makeRecordingContext(label: string, state: ScopeTxState, events: string[]): TransactionContext {
  const ctx: TransactionContext = {
    kind: "transaction", driver: { label },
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
      try { return await work(scoped); } finally { events.push(`scope:exit:${operation}`); }
    },
  };
  return ctx;
}

function createScopeTransactionManager(events: string[]) {
  const state: ScopeTxState = {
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
      const outer = makeRecordingContext(`actor-${state.withinActorCalls}`, state, events);
      state.outerTransactions.push(outer);
      events.push("tx:begin");
      const result = await work(outer);
      events.push("tx:commit");
      return result;
    },
  };
  return { manager, state };
}

function createRecordingCatalogReaderFactory(events: string[], bound: TransactionContext[]): CatalogCommerceReaderFactory {
  const products = new Map<string, CatalogCommerceProductTarget>([
    [productA, { targetType: "PRODUCT", productId: productA, businessId, name: "Product A", sku: "SKU-A", currentCost: php(500), currentRetailPrice: php(1000), currentTechnicianPrice: php(800) }],
    [productB, { targetType: "PRODUCT", productId: productB, businessId, name: "Product B", sku: "SKU-B", currentCost: php(300), currentRetailPrice: php(700), currentTechnicianPrice: php(600) }],
  ]);
  const bundles = new Map<string, CatalogCommerceBundleTarget>([
    [bundleId, {
      targetType: "BUNDLE", bundleId, businessId, name: "Bundle Kit", sku: "KIT-1",
      currentCost: null, currentRetailPrice: php(2200), currentTechnicianPrice: php(1800),
      components: [{ productId: productB, requiredQuantity: BigInt(2) }, { productId: productA, requiredQuantity: BigInt(1) }],
    }],
  ]);
  return {
    forTransaction(context) {
      bound.push(context);
      return {
        resolveProduct(_b, id) { events.push(`cat:resolveProduct:${id}`); return Promise.resolve(products.get(id) ?? null); },
        resolveBundle(_b, id) { events.push(`cat:resolveBundle:${id}`); return Promise.resolve(bundles.get(id) ?? null); },
        resolvePrice: unused,
      };
    },
  };
}

function createRecordingReservationRepository(events: string[]) {
  const lockedProducts: string[] = [];
  const positions = new Map([
    [productA, { id: positionA, onHandQuantity: BigInt(20), reservedQuantity: BigInt(0) }],
    [productB, { id: positionB, onHandQuantity: BigInt(20), reservedQuantity: BigInt(0) }],
  ]);
  const stored: StockReservationRecord[] = [];
  let seq = 0;
  const repo: StockReservationRepository = {
    claimIdempotency: unused, completeIdempotency: unused, appendStockMovement: unused,
    findReservationBySource: unused, lockReservation: unused, updateReservationStatus: unused, appendOutboxEvent: unused,
    lockReservationsBySource() { events.push("inv:lockReservationsBySource"); return Promise.resolve(stored); },
    lockOrCreatePosition(input) {
      lockedProducts.push(input.productId);
      events.push(`inv:lockOrCreatePosition:${input.productId}`);
      const p = positions.get(input.productId)!;
      return Promise.resolve({ id: p.id, state: { businessId: input.businessId, locationId: input.locationId, productId: input.productId, onHandQuantity: p.onHandQuantity, reservedQuantity: p.reservedQuantity } });
    },
    savePosition(record) {
      events.push(`inv:savePosition:${record.state.productId}`);
      positions.set(record.state.productId, { id: record.id, onHandQuantity: record.state.onHandQuantity, reservedQuantity: record.state.reservedQuantity });
      return Promise.resolve();
    },
    createReservation(input) {
      seq += 1;
      events.push(`inv:createReservation:${input.productId}:${input.quantity.toString()}`);
      const record: StockReservationRecord = {
        id: asStockReservationId(`00000000-0000-4000-8000-0000000009${String(seq).padStart(2, "0")}`),
        businessId: input.businessId, locationId: input.locationId, inventoryPositionId: input.inventoryPositionId,
        productId: input.productId, quantity: input.quantity, sourceNamespace: input.sourceNamespace,
        sourceReference: input.sourceReference, sourceLineReference: input.sourceLineReference,
        status: "ACTIVE", consumedStockMovementId: null, actorId: input.actorId,
      };
      stored.push(record);
      return Promise.resolve({ record, created: true });
    },
  };
  return { repo, lockedProducts };
}

function createRecordingSalesRepository(events: string[]): SalesRepository {
  const committed = new Map<string, { readonly fingerprint: string; readonly outcome: unknown }>();
  let pending: { readonly id: string; readonly key: string; readonly fingerprint: string } | null = null;
  const existingPayments: PaymentRecord[] = [];
  const seededOrder: Order = {
    id: orderId, businessId, locationId, channel: "WHOLESALE", paymentTerms: "CREDIT_AR",
    fulfillmentStatus: "RESERVED", totalAmount: php(5000), createdBy: actorId, createdAt: fixedClock.now(), fulfilledAt: null,
  };
  return {
    claimIdempotency(input): Promise<SalesIdempotencyClaim> {
      events.push("sales:claimIdempotency");
      const key = `${input.operationNamespace}:${input.idempotencyKey}`;
      const found = committed.get(key);
      if (found) return Promise.resolve({ kind: "COMMITTED", record: { id: "rec-1", requestFingerprint: found.fingerprint, outcome: found.outcome } });
      pending = { id: `rec-${committed.size + 1}`, key, fingerprint: input.requestFingerprint };
      return Promise.resolve({ kind: "CLAIMED", recordId: pending.id });
    },
    completeIdempotency(recordId, outcome) {
      events.push("sales:completeIdempotency");
      if (pending && pending.id === recordId) committed.set(pending.key, { fingerprint: pending.fingerprint, outcome });
      return Promise.resolve();
    },
    createOrder() { events.push("sales:createOrder"); return Promise.resolve(); },
    createOrderItems() { events.push("sales:createOrderItems"); return Promise.resolve(); },
    createPayments(payments) {
      events.push("sales:createPayments");
      for (const p of payments) existingPayments.push({ method: p.method, amount: p.amount, externalReference: p.externalReference });
      return Promise.resolve();
    },
    lockOrderForWholesale() { events.push("sales:lockOrderForWholesale"); return Promise.resolve(seededOrder); },
    listOrderPayments() { events.push("sales:listOrderPayments"); return Promise.resolve([...existingPayments]); },
    markWholesaleFulfilled: unused, markWholesaleCancelled: unused,
    appendOutboxEvent() { events.push("sales:appendOutboxEvent"); return Promise.resolve(); },
  };
}

function createHarness() {
  const events: string[] = [];
  const tx = createScopeTransactionManager(events);
  const salesBound: TransactionContext[] = [];
  const catalogBound: TransactionContext[] = [];
  const writerBound: TransactionContext[] = [];
  const inventoryRepoBound: TransactionContext[] = [];
  const salesRepo = createRecordingSalesRepository(events);
  const salesFactory: SalesRepositoryFactory = { forTransaction(c) { salesBound.push(c); return salesRepo; } };
  const catalogFactory = createRecordingCatalogReaderFactory(events, catalogBound);
  const { repo: invRepo, lockedProducts } = createRecordingReservationRepository(events);
  const invRepoFactory: StockReservationRepositoryFactory = { forTransaction(c) { inventoryRepoBound.push(c); return invRepo; } };
  const innerWriter = new TransactionBoundWholesaleInventoryCommerceWriterFactory(invRepoFactory);
  const writerFactory: WholesaleInventoryCommerceWriterFactory = { forTransaction(c) { writerBound.push(c); return innerWriter.forTransaction(c); } };
  const contexts = { getExecutionContext: () => Promise.resolve(managerContext) };
  return {
    events, tx, bound: { sales: salesBound, catalog: catalogBound, writer: writerBound, inventoryRepo: inventoryRepoBound }, lockedProducts,
    createOrder: new CreateWholesaleOrder(contexts, tx.manager, salesFactory, catalogFactory, writerFactory, fixedClock),
    recordPayment: new RecordOrderPayment(contexts, tx.manager, salesFactory, fixedClock),
  };
}

function expectCreateScopeBindings(h: ReturnType<typeof createHarness>) {
  const outerTx = h.tx.state.outerTransactions[0]!;
  const salesScoped = h.tx.state.scopedTransactions[0]!;
  const invScoped = h.tx.state.scopedTransactions[1]!;
  expect([salesScoped.operation, invScoped.operation]).toEqual([CREATE_WHOLESALE_ORDER_OPERATION_NAMESPACE, RESERVE_WHOLESALE_OPERATION_MARKER]);
  expect(salesScoped.parent).toBe(outerTx);
  expect(salesScoped.context).not.toBe(outerTx);
  expect(invScoped.parent).toBe(salesScoped.context);
  expect(invScoped.context).not.toBe(outerTx);
  expect(invScoped.context).not.toBe(salesScoped.context);
  expect(h.bound.sales[0]).toBe(salesScoped.context);
  expect(h.bound.catalog[0]).toBe(salesScoped.context);
  expect(h.bound.writer[0]).toBe(salesScoped.context);
  expect(h.bound.inventoryRepo[0]).toBe(invScoped.context);
  expect(h.lockedProducts).toEqual([productA, productB]);
}

describe("CreateWholesaleOrder nested operation scopes", () => {
  it("runs CreateWholesaleOrder -> reserveWholesale in exact nested scopes with exact Money math and clean replay", async () => {
    const h = createHarness();
    const cmd = {
      idempotencyKey: "ws-create-scope-1",
      paymentTerms: "COD" as const,
      lines: [
        { targetType: "BUNDLE" as const, targetId: bundleId, quantity: BigInt(2), negotiatedBaseUnitPrice: php(2000), manualDiscountPerUnit: php(100) },
        { targetType: "PRODUCT" as const, targetId: productA, quantity: BigInt(3), negotiatedBaseUnitPrice: php(900) },
      ],
      payments: [{ method: "CASH" as const, amount: php(2500), externalReference: "DEP-1" }],
    };
    const first = await h.createOrder.execute(cmd);
    expect([
      first.channel, first.fulfillmentStatus, first.paymentTerms, first.paymentStatus,
      first.totalAmount.minorUnits, first.paidAmount.minorUnits, first.outstandingAmount.minorUnits,
      h.tx.state.withinActorCalls, h.tx.state.withinTransactionCalls, h.tx.state.rawQueries,
    ]).toEqual(["WHOLESALE", "RESERVED", "COD", "PARTIALLY_PAID", BigInt(6500), BigInt(2500), BigInt(4000), 1, 0, []]);
    expectCreateScopeBindings(h);
    expect(h.events).toEqual([
      "tx:begin", `scope:enter:${CREATE_WHOLESALE_ORDER_OPERATION_NAMESPACE}`,
      "sales:claimIdempotency", `cat:resolveBundle:${bundleId}`, `cat:resolveProduct:${productA}`, `cat:resolveProduct:${productB}`,
      `scope:enter:${RESERVE_WHOLESALE_OPERATION_MARKER}`, "inv:lockReservationsBySource",
      `inv:lockOrCreatePosition:${productA}`, `inv:lockOrCreatePosition:${productB}`,
      `inv:createReservation:${productB}:4`, `inv:createReservation:${productA}:2`, `inv:createReservation:${productA}:3`,
      `inv:savePosition:${productA}`, `inv:savePosition:${productB}`,
      `scope:exit:${RESERVE_WHOLESALE_OPERATION_MARKER}`,
      "sales:createOrder", "sales:createOrderItems", "sales:createPayments", "sales:appendOutboxEvent", "sales:completeIdempotency",
      `scope:exit:${CREATE_WHOLESALE_ORDER_OPERATION_NAMESPACE}`, "tx:commit",
    ]);
    const replay = await h.createOrder.execute(cmd);
    expect([replay, h.tx.state.enteredOperations, h.tx.state.rawQueries, h.bound.inventoryRepo.length]).toEqual([
      first, [CREATE_WHOLESALE_ORDER_OPERATION_NAMESPACE, RESERVE_WHOLESALE_OPERATION_MARKER, CREATE_WHOLESALE_ORDER_OPERATION_NAMESPACE], [], 1,
    ]);
  });

});

describe("RecordOrderPayment typed operation scope", () => {
  it("runs RecordOrderPayment in exact sales scope with partial-to-full balance math and clean replay", async () => {
    const h = createHarness();
    const firstCmd = { orderId, idempotencyKey: "pay-scope-1", method: "GCASH" as const, amount: php(2000), externalReference: "GC-1" };
    const first = await h.recordPayment.execute(firstCmd);
    expect([
      first.paymentStatus, first.totalAmount.minorUnits, first.paidAmount.minorUnits, first.outstandingAmount.minorUnits,
      h.tx.state.withinActorCalls, h.tx.state.withinTransactionCalls, h.tx.state.rawQueries,
    ]).toEqual(["PARTIALLY_PAID", BigInt(5000), BigInt(2000), BigInt(3000), 1, 0, []]);
    const outerTx = h.tx.state.outerTransactions[0]!;
    const salesScoped = h.tx.state.scopedTransactions[0]!;
    expect([salesScoped.operation, salesScoped.parent === outerTx, salesScoped.context === outerTx, h.bound.sales[0] === salesScoped.context]).toEqual([
      RECORD_ORDER_PAYMENT_OPERATION_NAMESPACE, true, false, true,
    ]);
    expect(salesScoped.parent).toBe(outerTx);
    expect(h.bound.sales[0]).toBe(salesScoped.context);
    const replay = await h.recordPayment.execute(firstCmd);
    const second = await h.recordPayment.execute({ orderId, idempotencyKey: "pay-scope-2", method: "CASH", amount: php(3000) });
    expect([replay, second.paymentStatus, second.paidAmount.minorUnits, second.outstandingAmount.minorUnits, h.tx.state.enteredOperations, h.tx.state.rawQueries]).toEqual([
      first, "PAID", BigInt(5000), BigInt(0),
      [RECORD_ORDER_PAYMENT_OPERATION_NAMESPACE, RECORD_ORDER_PAYMENT_OPERATION_NAMESPACE, RECORD_ORDER_PAYMENT_OPERATION_NAMESPACE], [],
    ]);
  });
});
