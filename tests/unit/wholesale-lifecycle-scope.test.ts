import { describe, expect, it } from "vitest";

import { asProductId } from "../../src/modules/catalog";
import {
  FULFILL_WHOLESALE_OPERATION_MARKER, RELEASE_WHOLESALE_OPERATION_MARKER, RESERVE_WHOLESALE_OPERATION_MARKER,
  TransactionBoundWholesaleInventoryCommerceWriterFactory, WHOLESALE_RESERVATION_SOURCE_NAMESPACE,
  asInventoryPositionId, asStockMovementId, asStockReservationId,
  type StockReservationRecord, type StockReservationRepository, type StockReservationRepositoryFactory,
  type WholesaleInventoryCommerceWriterFactory,
} from "../../src/modules/inventory";
import {
  CANCEL_WHOLESALE_ORDER_OPERATION_NAMESPACE, CancelWholesaleOrder,
  FULFILL_WHOLESALE_ORDER_OPERATION_NAMESPACE, FulfillWholesaleOrder, asOrderId,
  type Order, type SalesIdempotencyClaim, type SalesRepository, type SalesRepositoryFactory,
} from "../../src/modules/sales";
import type { ExecutionContext } from "../../src/shared/primitives/execution-context";
import { asActorId, asBusinessId, asLocationId, asMembershipId } from "../../src/shared/primitives/identifiers";
import { Money } from "../../src/shared/primitives/money";
import type { TransactionContext, TransactionManager, TransactionOperation } from "../../src/shared/primitives/transaction";

const actorId = asActorId("00000000-0000-4000-8000-000000000601");
const businessId = asBusinessId("00000000-0000-4000-8000-000000000602");
const locationId = asLocationId("00000000-0000-4000-8000-000000000603");
const membershipId = asMembershipId("00000000-0000-4000-8000-000000000604");
const orderId = asOrderId("00000000-0000-4000-8000-000000000605");
const productA = asProductId("00000000-0000-4000-8000-000000000610");
const productB = asProductId("00000000-0000-4000-8000-000000000611");
const positionA = asInventoryPositionId("00000000-0000-4000-8000-000000000612");
const positionB = asInventoryPositionId("00000000-0000-4000-8000-000000000613");
const reservationA = asStockReservationId("00000000-0000-4000-8000-000000000614");
const reservationB = asStockReservationId("00000000-0000-4000-8000-000000000615");
const movementA = asStockMovementId("00000000-0000-4000-8000-000000000616");
const movementB = asStockMovementId("00000000-0000-4000-8000-000000000617");
const claimRecordId = "00000000-0000-4000-8000-000000000618";
const fixedClock = { now: () => new Date("2026-12-20T12:00:00.000Z") };
const managerContext: ExecutionContext = { actorId, businessId, locationId, membershipId, role: "MANAGER" };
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

function createNestedScopeTransactionManager(events: string[]) {
  const state: NestedScopeTxState = {
    withinActorCalls: 0, withinTransactionCalls: 0, rawQueries: [],
    enteredOperations: [], outerTransactions: [], scopedTransactions: [],
  };
  const manager: TransactionManager = {
    withinTransaction() { state.withinTransactionCalls += 1; return Promise.reject(new Error("Expected withinActorTransaction")); },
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
  let order: Order = {
    id: orderId, businessId, locationId, channel: "WHOLESALE", paymentTerms: "COD",
    fulfillmentStatus: "RESERVED", totalAmount: Money.fromMinorUnits(BigInt(2500), "PHP"),
    createdBy: actorId, createdAt: new Date("2026-12-20T10:00:00.000Z"), fulfilledAt: null,
  };
  const committed = new Map<string, { readonly fingerprint: string; readonly outcome: unknown }>();
  let pending: { readonly key: string; readonly fingerprint: string } | null = null;
  return {
    claimIdempotency(input): Promise<SalesIdempotencyClaim> {
      events.push("sales:claimIdempotency");
      const key = `${input.operationNamespace}:${input.idempotencyKey}`;
      const existing = committed.get(key);
      if (existing) {
        return Promise.resolve({ kind: "COMMITTED", record: { id: claimRecordId, requestFingerprint: existing.fingerprint, outcome: existing.outcome } });
      }
      pending = { key, fingerprint: input.requestFingerprint };
      return Promise.resolve({ kind: "CLAIMED", recordId: claimRecordId });
    },
    completeIdempotency(_id, outcome) {
      events.push("sales:completeIdempotency");
      if (pending) committed.set(pending.key, { fingerprint: pending.fingerprint, outcome });
      pending = null;
      return Promise.resolve();
    },
    createOrder: unused, createOrderItems: unused, createPayments: unused,
    lockOrderForWholesale: () => { events.push("sales:lockOrderForWholesale"); return Promise.resolve(order); },
    listOrderPayments: () => { events.push("sales:listOrderPayments"); return Promise.resolve([]); },
    markWholesaleFulfilled: (_b, _l, _o, fulfilledAt) => {
      events.push("sales:markWholesaleFulfilled");
      order = { ...order, fulfillmentStatus: "FULFILLED", fulfilledAt };
      return Promise.resolve();
    },
    markWholesaleCancelled: () => {
      events.push("sales:markWholesaleCancelled");
      order = { ...order, fulfillmentStatus: "CANCELLED" };
      return Promise.resolve();
    },
    appendOutboxEvent: () => { events.push("sales:appendOutboxEvent"); return Promise.resolve(); },
  };
}

function seedActiveReservations(): StockReservationRecord[] {
  return [
    { id: reservationB, businessId, inventoryPositionId: positionB, productId: productB, locationId, quantity: BigInt(3), sourceNamespace: WHOLESALE_RESERVATION_SOURCE_NAMESPACE, sourceReference: orderId, sourceLineReference: "line-2", status: "ACTIVE", consumedStockMovementId: null, actorId },
    { id: reservationA, businessId, inventoryPositionId: positionA, productId: productA, locationId, quantity: BigInt(2), sourceNamespace: WHOLESALE_RESERVATION_SOURCE_NAMESPACE, sourceReference: orderId, sourceLineReference: "line-1", status: "ACTIVE", consumedStockMovementId: null, actorId },
  ];
}

function createRecordingReservationRepository(events: string[], initialReservations: StockReservationRecord[]) {
  const reservations = [...initialReservations];
  const positions = new Map([
    [productA, { id: positionA, onHandQuantity: BigInt(10), reservedQuantity: initialReservations.length > 0 ? BigInt(2) : BigInt(0) }],
    [productB, { id: positionB, onHandQuantity: BigInt(10), reservedQuantity: initialReservations.length > 0 ? BigInt(3) : BigInt(0) }],
  ]);
  const lockedProducts: string[] = [];
  let movementIndex = 0;
  const repo: StockReservationRepository = {
    claimIdempotency: unused, completeIdempotency: unused, appendOutboxEvent: unused, findReservationBySource: unused, lockReservation: unused,
    lockOrCreatePosition(input) {
      lockedProducts.push(input.productId);
      events.push(`inv:lockOrCreatePosition:${input.productId}`);
      const pos = positions.get(input.productId)!;
      return Promise.resolve({ id: pos.id, state: { businessId: input.businessId, locationId: input.locationId, productId: input.productId, onHandQuantity: pos.onHandQuantity, reservedQuantity: pos.reservedQuantity } });
    },
    savePosition(record) {
      events.push(`inv:savePosition:${record.state.productId}`);
      positions.set(record.state.productId, { id: record.id, onHandQuantity: record.state.onHandQuantity, reservedQuantity: record.state.reservedQuantity });
      return Promise.resolve();
    },
    appendStockMovement(input) {
      events.push(`inv:appendStockMovement:${input.productId}`);
      movementIndex += 1;
      return Promise.resolve(movementIndex === 1 ? movementA : movementB);
    },
    lockReservationsBySource: () => { events.push("inv:lockReservationsBySource"); return Promise.resolve(reservations); },
    createReservation(input) {
      events.push(`inv:createReservation:${input.productId}`);
      const record: StockReservationRecord = { id: input.productId === productA ? reservationA : reservationB, businessId: input.businessId, inventoryPositionId: input.inventoryPositionId, productId: input.productId, locationId: input.locationId, quantity: input.quantity, sourceNamespace: input.sourceNamespace, sourceReference: input.sourceReference, sourceLineReference: input.sourceLineReference, status: "ACTIVE", consumedStockMovementId: null, actorId: input.actorId };
      reservations.push(record);
      return Promise.resolve({ created: true, record });
    },
    updateReservationStatus(_b, resId, status, consumedStockMovementId) {
      const idx = reservations.findIndex((item) => item.id === resId);
      const updated: StockReservationRecord = { ...reservations[idx]!, status, consumedStockMovementId };
      reservations[idx] = updated;
      events.push(`inv:updateReservationStatus:${updated.productId}:${status}`);
      return Promise.resolve(updated);
    },
  };
  return { repo, lockedProducts };
}

function createHarness() {
  const events: string[] = [];
  const tx = createNestedScopeTransactionManager(events);
  const salesRepo = createRecordingSalesRepository(events);
  const { repo: invRepo, lockedProducts } = createRecordingReservationRepository(events, seedActiveReservations());
  const salesBound: TransactionContext[] = [];
  const writerBound: TransactionContext[] = [];
  const inventoryRepoBound: TransactionContext[] = [];
  const salesFactory: SalesRepositoryFactory = { forTransaction: (c) => { salesBound.push(c); return salesRepo; } };
  const invRepoFactory: StockReservationRepositoryFactory = { forTransaction: (c) => { inventoryRepoBound.push(c); return invRepo; } };
  const realWriterFactory = new TransactionBoundWholesaleInventoryCommerceWriterFactory(invRepoFactory);
  const writerFactory: WholesaleInventoryCommerceWriterFactory = { forTransaction: (c) => { writerBound.push(c); return realWriterFactory.forTransaction(c); } };
  const contexts = { getExecutionContext: () => Promise.resolve(managerContext) };
  return {
    events, tx, bound: { sales: salesBound, writer: writerBound, inventoryRepo: inventoryRepoBound }, lockedProducts,
    fulfill: new FulfillWholesaleOrder(contexts, tx.manager, salesFactory, writerFactory, fixedClock),
    cancel: new CancelWholesaleOrder(contexts, tx.manager, salesFactory, writerFactory, fixedClock),
  };
}

function expectNestedScopeBindings(h: ReturnType<typeof createHarness>, salesOp: TransactionOperation, invOp: TransactionOperation) {
  const outerTx = h.tx.state.outerTransactions[0]!;
  const salesScoped = h.tx.state.scopedTransactions[0]!;
  const invScoped = h.tx.state.scopedTransactions[1]!;
  expect(h.tx.state.enteredOperations).toEqual([salesOp, invOp]);
  expect(salesScoped.parent).toBe(outerTx);
  expect(invScoped.parent).toBe(salesScoped.context);
  expect(salesScoped.context).not.toBe(outerTx);
  expect(invScoped.context).not.toBe(salesScoped.context);
  expect(h.bound.sales[0]).toBe(salesScoped.context);
  expect(h.bound.writer[0]).toBe(salesScoped.context);
  expect(h.bound.inventoryRepo[0]).toBe(invScoped.context);
  expect(h.lockedProducts).toEqual([productA, productB]);
}

describe("WholesaleOrderLifecycle nested scopes", () => {
  it("runs FulfillWholesaleOrder -> fulfillWholesaleReservations in exact nested scopes and replays cleanly", async () => {
    const h = createHarness();
    const first = await h.fulfill.execute({ orderId, idempotencyKey: "fulfill-scope-1" });
    expect([first.fulfillmentStatus, h.tx.state.withinActorCalls, h.tx.state.withinTransactionCalls, h.tx.state.rawQueries]).toEqual(["FULFILLED", 1, 0, []]);
    expectNestedScopeBindings(h, FULFILL_WHOLESALE_ORDER_OPERATION_NAMESPACE, FULFILL_WHOLESALE_OPERATION_MARKER);
    expect(h.events).toEqual([
      "tx:begin", `scope:enter:${FULFILL_WHOLESALE_ORDER_OPERATION_NAMESPACE}`,
      "sales:claimIdempotency", "sales:lockOrderForWholesale", "sales:listOrderPayments",
      `scope:enter:${FULFILL_WHOLESALE_OPERATION_MARKER}`, "inv:lockReservationsBySource",
      `inv:lockOrCreatePosition:${productA}`, `inv:lockOrCreatePosition:${productB}`,
      `inv:savePosition:${productA}`, `inv:savePosition:${productB}`,
      `inv:appendStockMovement:${productA}`, `inv:updateReservationStatus:${productA}:CONSUMED`,
      `inv:appendStockMovement:${productB}`, `inv:updateReservationStatus:${productB}:CONSUMED`,
      `scope:exit:${FULFILL_WHOLESALE_OPERATION_MARKER}`, "sales:markWholesaleFulfilled",
      "sales:appendOutboxEvent", "sales:completeIdempotency",
      `scope:exit:${FULFILL_WHOLESALE_ORDER_OPERATION_NAMESPACE}`, "tx:commit",
    ]);
    const replay = await h.fulfill.execute({ orderId, idempotencyKey: "fulfill-scope-1" });
    expect([replay, h.tx.state.enteredOperations, h.tx.state.rawQueries, h.bound.inventoryRepo.length]).toEqual([
      first, [FULFILL_WHOLESALE_ORDER_OPERATION_NAMESPACE, FULFILL_WHOLESALE_OPERATION_MARKER, FULFILL_WHOLESALE_ORDER_OPERATION_NAMESPACE], [], 1,
    ]);
  });

  it("runs CancelWholesaleOrder -> releaseWholesaleReservations in exact nested scopes and replays cleanly", async () => {
    const h = createHarness();
    const first = await h.cancel.execute({ orderId, idempotencyKey: "cancel-scope-1" });
    expect([first.fulfillmentStatus, h.tx.state.withinActorCalls, h.tx.state.rawQueries]).toEqual(["CANCELLED", 1, []]);
    expectNestedScopeBindings(h, CANCEL_WHOLESALE_ORDER_OPERATION_NAMESPACE, RELEASE_WHOLESALE_OPERATION_MARKER);
    const replay = await h.cancel.execute({ orderId, idempotencyKey: "cancel-scope-1" });
    expect([replay, h.tx.state.enteredOperations, h.tx.state.rawQueries, h.bound.inventoryRepo.length]).toEqual([
      first, [CANCEL_WHOLESALE_ORDER_OPERATION_NAMESPACE, RELEASE_WHOLESALE_OPERATION_MARKER, CANCEL_WHOLESALE_ORDER_OPERATION_NAMESPACE], [], 1,
    ]);
  });
});

describe("WholesaleInventoryCommerceWriter lazy binding", () => {
  it("binds StockReservationRepository lazily inside reserveWholesale and skips scope on auth failure", async () => {
    const events: string[] = [];
    const tx = createNestedScopeTransactionManager(events);
    const { repo, lockedProducts } = createRecordingReservationRepository(events, []);
    const boundContexts: TransactionContext[] = [];
    const callerTx = tx.makeContext("caller");
    const writer = new TransactionBoundWholesaleInventoryCommerceWriterFactory({
      forTransaction(c) { boundContexts.push(c); return repo; },
    }).forTransaction(callerTx);
    expect(boundContexts).toEqual([]);

    await expect(writer.reserveWholesale({
      executionContext: cashierContext, sourceNamespace: WHOLESALE_RESERVATION_SOURCE_NAMESPACE,
      sourceReference: orderId, demands: [{ productId: productA, quantity: BigInt(1), sourceLineReference: "l1" }],
    })).rejects.toMatchObject({ code: "NOT_AUTHORIZED" });
    expect([tx.state.enteredOperations, boundContexts, tx.state.rawQueries]).toEqual([[], [], []]);

    const reserveCmd = {
      executionContext: managerContext, sourceNamespace: WHOLESALE_RESERVATION_SOURCE_NAMESPACE, sourceReference: orderId,
      demands: [
        { productId: productB, quantity: BigInt(3), sourceLineReference: "line-2" },
        { productId: productA, quantity: BigInt(2), sourceLineReference: "line-1" },
      ],
    };
    const reserved = await writer.reserveWholesale(reserveCmd);
    const replayed = await writer.reserveWholesale(reserveCmd);
    expect([reserved.length, replayed, lockedProducts, tx.state.enteredOperations, tx.state.rawQueries]).toEqual([
      2, reserved, [productA, productB], [RESERVE_WHOLESALE_OPERATION_MARKER, RESERVE_WHOLESALE_OPERATION_MARKER], [],
    ]);
    expect(tx.state.scopedTransactions[0]!.parent).toBe(callerTx);
    expect(boundContexts[0]).toBe(tx.state.scopedTransactions[0]!.context);
  });
});
