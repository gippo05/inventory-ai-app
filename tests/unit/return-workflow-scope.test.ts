import { describe, expect, it } from "vitest";

import { asProductId } from "../../src/modules/catalog";
import { RESTOCK_RETURNED_OPERATION_MARKER, TransactionBoundInventoryReturnWriterFactory, asInventoryPositionId, asStockMovementId, type AppendStockMovementInput, type InventoryRepository, type InventoryRepositoryFactory, type InventoryReturnWriterFactory } from "../../src/modules/inventory";
import { APPROVE_REFUND_OPERATION_NAMESPACE, ApproveRefund, CREATE_RETURN_OPERATION_NAMESPACE, CreateReturn, INSPECT_RETURN_OPERATION_NAMESPACE, InspectReturn, RECEIVE_RETURN_OPERATION_NAMESPACE, REJECT_REFUND_OPERATION_NAMESPACE, REQUEST_REFUND_OPERATION_NAMESPACE, ReceiveReturn, RejectRefund, RequestRefund, asOrderId, type PaymentRecord, type ReturnItemRecord, type ReturnRepository, type ReturnRepositoryFactory, type ReturnSourceItem } from "../../src/modules/sales";
import type { Clock } from "../../src/shared/primitives/clock";
import type { ExecutionContext } from "../../src/shared/primitives/execution-context";
import { asActorId, asBusinessId, asLocationId, asMembershipId } from "../../src/shared/primitives/identifiers";
import { Money } from "../../src/shared/primitives/money";
import type { TransactionContext, TransactionManager, TransactionOperation } from "../../src/shared/primitives/transaction";

const actorId = asActorId("00000000-0000-4000-8000-000000000101");
const businessId = asBusinessId("00000000-0000-4000-8000-000000000102");
const locationId = asLocationId("00000000-0000-4000-8000-000000000103");
const membershipId = asMembershipId("00000000-0000-4000-8000-000000000104");
const orderId = asOrderId("00000000-0000-4000-8000-000000000105");
const orderItemId = "00000000-0000-4000-8000-000000000106";
const returnId = "00000000-0000-4000-8000-000000000107";
const returnItemId = "00000000-0000-4000-8000-000000000108";
const refundRequestId = "00000000-0000-4000-8000-000000000109";
const productA = asProductId("00000000-0000-4000-8000-000000000110");
const productB = asProductId("00000000-0000-4000-8000-000000000111");
const bundleId = "00000000-0000-4000-8000-000000000112";
const positionId = asInventoryPositionId("00000000-0000-4000-8000-000000000113");
const movementId = asStockMovementId("00000000-0000-4000-8000-000000000114");

const managerContext: ExecutionContext = { actorId, businessId, locationId, membershipId, role: "MANAGER" };
const fixedClock: Clock = { now: () => new Date("2026-09-06T12:00:00.000Z") };
const php = (minor: number) => Money.fromMinorUnits(BigInt(minor), "PHP");
const orderDate = new Date("2026-09-05T12:00:00.000Z");
const unused = () => Promise.reject(new Error("Unused"));

interface NestedScopeState {
  withinTransactionCalls: number;
  withinActorCalls: number;
  readonly rawQueries: string[];
  readonly enteredOperations: TransactionOperation[];
  readonly outerTransactions: TransactionContext[];
  readonly scopedTransactions: { readonly operation: TransactionOperation; readonly parent: TransactionContext; readonly context: TransactionContext }[];
}

const fulfilledOrder = {
  id: orderId, businessId, locationId, channel: "PHYSICAL_STORE" as const, paymentTerms: "PAY_NOW" as const,
  fulfillmentStatus: "FULFILLED" as const, totalAmount: php(3000), createdBy: actorId,
  createdAt: orderDate, fulfilledAt: orderDate,
};

const orderPayment: PaymentRecord = { method: "CASH", amount: php(3000), externalReference: null };

const returnSourceItem: ReturnSourceItem = {
  id: orderItemId, orderId, targetType: "PRODUCT", targetId: productA, quantity: BigInt(3),
  returnedQuantity: BigInt(0), historicalComponents: null, historicalBundleSource: null,
};

function makeReturnItem(overrides: Partial<ReturnItemRecord> = {}): ReturnItemRecord {
  return {
    id: returnItemId, businessId, locationId, returnId, orderId, orderItemId, quantity: BigInt(3), state: "RECEIVED",
    targetType: "BUNDLE", targetId: bundleId,
    historicalComponents: [{ productId: productB, requiredQuantity: "1" }, { productId: productA, requiredQuantity: "2" }],
    historicalBundleSource: "ORDER_ITEM_SNAPSHOT",
    receivedBy: actorId, receivedAt: new Date("2026-09-05T14:00:00.000Z"),
    sellableQuantity: null, unsellableQuantity: null, inspectedBy: null, inspectedAt: null, inspectionNote: null,
    ...overrides,
  };
}

const pendingRefundRequest = {
  id: refundRequestId, businessId, locationId, orderId, returnId, returnItemId, amount: php(500), reason: "Defective",
  status: "PENDING" as const, requestedBy: actorId, requestedAt: new Date("2026-09-05T15:00:00.000Z"), decidedBy: null, decidedAt: null,
};

function createNestedScopeTransactionManager(events: string[]) {
  const state: NestedScopeState = {
    withinTransactionCalls: 0, withinActorCalls: 0, rawQueries: [],
    enteredOperations: [], outerTransactions: [], scopedTransactions: [],
  };

  function createContext(label: string): TransactionContext {
    const context: TransactionContext = {
      kind: "transaction",
      driver: { label },
      query: (statement) => { state.rawQueries.push(statement); return Promise.resolve([]); },
      withOperationScope: async (operation, work) => {
        state.enteredOperations.push(operation);
        events.push(`scope:enter:${operation}`);
        const scoped = createContext(operation);
        state.scopedTransactions.push({ operation, parent: context, context: scoped });
        try {
          return await work(scoped);
        } finally {
          events.push(`scope:exit:${operation}`);
        }
      },
    };
    return context;
  }

  function executeTransaction<T>(work: (context: TransactionContext) => Promise<T>): Promise<T> {
    const outer = createContext("outer");
    state.outerTransactions.push(outer);
    return work(outer);
  }

  const manager: TransactionManager = {
    withinTransaction: (work) => { state.withinTransactionCalls += 1; return executeTransaction(work); },
    withinActorTransaction: (_actor, work) => { state.withinActorCalls += 1; return executeTransaction(work); },
  };
  return { manager, state };
}

function createIdempotencyHandlers(events: string[], counters: { completeCalls: number }): Pick<ReturnRepository, "claimIdempotency" | "completeIdempotency"> {
  const ledger = new Map<string, { readonly id: string; readonly requestFingerprint: string; outcome: unknown }>();
  return {
    claimIdempotency(input) {
      events.push(`return:claim:${input.operationNamespace}`);
      const key = `${input.operationNamespace}:${input.idempotencyKey}`;
      const saved = ledger.get(key);
      if (saved) return Promise.resolve({ kind: "COMMITTED", record: { id: saved.id, requestFingerprint: saved.requestFingerprint, outcome: saved.outcome } });
      ledger.set(key, { id: key, requestFingerprint: input.requestFingerprint, outcome: null });
      return Promise.resolve({ kind: "CLAIMED", recordId: key });
    },
    completeIdempotency(recordId, outcome) {
      counters.completeCalls += 1;
      events.push("return:complete");
      const entry = ledger.get(recordId);
      if (entry) entry.outcome = outcome;
      return Promise.resolve();
    },
  };
}

function createRecordingReturnRepository(events: string[]) {
  const state = { returnItem: makeReturnItem(), inspectCalls: 0, outboxCalls: 0, completeCalls: 0 };
  const emit = (label: string) => () => { events.push(label); return Promise.resolve(); };
  const repository: ReturnRepository = {
    ...createIdempotencyHandlers(events, state),
    createOrder: unused, createOrderItems: unused, createPayments: unused, markWholesaleFulfilled: unused, markWholesaleCancelled: unused,
    lockOrderForWholesale: () => { events.push("return:lock-order"); return Promise.resolve(fulfilledOrder); },
    listOrderPayments: () => Promise.resolve([orderPayment]),
    appendOutboxEvent: () => { state.outboxCalls += 1; events.push("return:outbox"); return Promise.resolve(); },
    listReturnSourceItems: () => Promise.resolve([returnSourceItem]),
    createReturn: emit("return:create"),
    findReturnItem: () => Promise.resolve(state.returnItem),
    lockReturnItem: () => Promise.resolve(state.returnItem),
    receiveReturnItem: emit("return:receive"),
    inspectReturnItem: () => { state.inspectCalls += 1; events.push("return:inspect"); return Promise.resolve(); },
    validateReturnLink: () => Promise.resolve(true),
    createRefundRequest: emit("refund:request"),
    findRefundRequest: () => Promise.resolve(pendingRefundRequest),
    lockRefundRequest: () => Promise.resolve(pendingRefundRequest),
    listRefundAmounts: () => Promise.resolve([]),
    decideRefundRequest: emit("refund:decide"),
    createRefund: emit("refund:create"),
  };
  return { repository, state };
}

function createRecordingInventoryRepository(events: string[]) {
  const lockedProducts: string[] = [];
  const movements: AppendStockMovementInput[] = [];
  const repository: InventoryRepository = {
    claimIdempotency: unused, completeIdempotency: unused, appendOutboxEvent: unused,
    lockOrCreatePosition(state) {
      lockedProducts.push(state.productId);
      events.push(`inventory:lock:${state.productId}`);
      return Promise.resolve({ id: positionId, state: { ...state, onHandQuantity: BigInt(10), reservedQuantity: BigInt(2) } });
    },
    savePosition(position) {
      events.push(`inventory:save:${position.state.productId}`);
      return Promise.resolve();
    },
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
  const returns = createRecordingReturnRepository(events);
  const inventory = createRecordingInventoryRepository(events);
  const returnBoundTransactions: TransactionContext[] = [];
  const writerBoundTransactions: TransactionContext[] = [];
  const inventoryBoundTransactions: TransactionContext[] = [];
  const returnFactory: ReturnRepositoryFactory = { forTransaction: (context) => { returnBoundTransactions.push(context); return returns.repository; } };
  const inventoryFactory: InventoryRepositoryFactory = { forTransaction: (context) => { inventoryBoundTransactions.push(context); return inventory.repository; } };
  const baseWriterFactory = new TransactionBoundInventoryReturnWriterFactory(inventoryFactory);
  const writerFactory: InventoryReturnWriterFactory = { forTransaction: (context) => { writerBoundTransactions.push(context); return baseWriterFactory.forTransaction(context); } };
  const deps = [{ getExecutionContext: () => Promise.resolve(managerContext) }, tx.manager, returnFactory, writerFactory, fixedClock] as const;
  return {
    events, tx: tx.state, returns: returns.state, inventory, returnBoundTransactions, writerBoundTransactions, inventoryBoundTransactions,
    create: new CreateReturn(...deps), receive: new ReceiveReturn(...deps), inspect: new InspectReturn(...deps),
    request: new RequestRefund(...deps), approve: new ApproveRefund(...deps), reject: new RejectRefund(...deps),
  };
}

async function runAllSixCommands() {
  const h = createHarness();
  h.returns.returnItem = makeReturnItem({ state: "RECORDED" });
  await h.create.execute({ orderId, items: [{ orderItemId, quantity: BigInt(1) }], reason: "Defective", idempotencyKey: "k-create" });
  await h.receive.execute({ returnId, returnItemId, idempotencyKey: "k-receive" });
  h.returns.returnItem = makeReturnItem({ state: "RECEIVED" });
  await h.inspect.execute({ returnId, returnItemId, sellableQuantity: BigInt(0), unsellableQuantity: BigInt(3), idempotencyKey: "k-inspect-unsellable" });
  await h.request.execute({ orderId, amount: php(500), reason: "Partial", returnId, returnItemId, idempotencyKey: "k-request" });
  await h.approve.execute({ refundRequestId, idempotencyKey: "k-approve" });
  await h.reject.execute({ refundRequestId, idempotencyKey: "k-reject" });
  return h;
}

async function runNestedInspectionAndReplay() {
  const h = createHarness();
  const cmd = { returnId, returnItemId, sellableQuantity: BigInt(2), unsellableQuantity: BigInt(1), inspectionNote: "Two sellable kits", idempotencyKey: "k-inspect-nested" };
  const first = await h.inspect.execute(cmd);
  const firstRun = {
    withinActorCalls: h.tx.withinActorCalls,
    withinTransactionCalls: h.tx.withinTransactionCalls,
    rawQueries: [...h.tx.rawQueries],
    enteredOperations: [...h.tx.enteredOperations],
    outerTx: h.tx.outerTransactions[0]!,
    salesScoped: h.tx.scopedTransactions[0]!,
    restockScoped: h.tx.scopedTransactions[1]!,
    returnBound: [...h.returnBoundTransactions],
    writerBound: [...h.writerBoundTransactions],
    inventoryBound: [...h.inventoryBoundTransactions],
    events: [...h.events],
  };
  const replay = await h.inspect.execute(cmd);
  return { h, first, firstRun, replay };
}

describe("Return workflow and RestockReturned typed operation scope", () => {
  it("declares exact typed scopes for all six Return/Refund commands with zero raw marker SQL and scoped repository binding", async () => {
    const h = await runAllSixCommands();
    expect([h.tx.withinActorCalls, h.tx.withinTransactionCalls, h.tx.rawQueries]).toEqual([6, 0, []]);
    expect(h.tx.enteredOperations).toEqual([
      CREATE_RETURN_OPERATION_NAMESPACE, RECEIVE_RETURN_OPERATION_NAMESPACE, INSPECT_RETURN_OPERATION_NAMESPACE,
      REQUEST_REFUND_OPERATION_NAMESPACE, APPROVE_REFUND_OPERATION_NAMESPACE, REJECT_REFUND_OPERATION_NAMESPACE,
    ]);
    expect(h.returnBoundTransactions).toEqual(h.tx.scopedTransactions.map((entry) => entry.context));
    expect(h.returnBoundTransactions.map((tx, idx) => tx === h.tx.outerTransactions[idx])).toEqual([false, false, false, false, false, false]);
    expect([h.writerBoundTransactions, h.inventoryBoundTransactions]).toEqual([[], []]);
  });

  it("nests InspectReturn -> RestockReturned under one actor transaction with distinct scoped handles and exact lifecycle ordering", async () => {
    const { h, first, firstRun, replay } = await runNestedInspectionAndReplay();
    expect(first).toEqual({
      returnId, returnItemId, orderId, state: "INSPECTED", transitionedAt: "2026-09-06T12:00:00.000Z", sellableQuantity: "2", unsellableQuantity: "1",
    });
    expect([firstRun.withinActorCalls, firstRun.withinTransactionCalls, firstRun.rawQueries]).toEqual([1, 0, []]);
    expect(firstRun.enteredOperations).toEqual([INSPECT_RETURN_OPERATION_NAMESPACE, RESTOCK_RETURNED_OPERATION_MARKER]);
    expect(firstRun.salesScoped.parent).toBe(firstRun.outerTx);
    expect(firstRun.restockScoped.parent).toBe(firstRun.salesScoped.context);
    expect([firstRun.returnBound, firstRun.writerBound, firstRun.inventoryBound]).toEqual([[firstRun.salesScoped.context], [firstRun.salesScoped.context], [firstRun.restockScoped.context]]);
    expect([firstRun.salesScoped.context === firstRun.outerTx, firstRun.restockScoped.context === firstRun.salesScoped.context, firstRun.restockScoped.context === firstRun.outerTx]).toEqual([false, false, false]);
    expect(h.inventory.lockedProducts).toEqual([productA, productB]);
    expect(h.inventory.movements.map((m) => [m.productId, m.quantityDelta, m.movementType])).toEqual([[productA, BigInt(4), "RETURN_RESTOCK"], [productB, BigInt(2), "RETURN_RESTOCK"]]);
    expect(firstRun.events).toEqual([
      `scope:enter:${INSPECT_RETURN_OPERATION_NAMESPACE}`, `return:claim:${INSPECT_RETURN_OPERATION_NAMESPACE}`, "return:lock-order", "return:inspect",
      `scope:enter:${RESTOCK_RETURNED_OPERATION_MARKER}`, `inventory:lock:${productA}`, `inventory:lock:${productB}`,
      `inventory:save:${productA}`, `inventory:movement:${productA}`, `inventory:save:${productB}`, `inventory:movement:${productB}`,
      `scope:exit:${RESTOCK_RETURNED_OPERATION_MARKER}`, "return:outbox", "return:complete", `scope:exit:${INSPECT_RETURN_OPERATION_NAMESPACE}`,
    ]);
    expect(replay).toEqual(first);
    expect([h.returns.inspectCalls, h.returns.outboxCalls, h.returns.completeCalls]).toEqual([1, 1, 1]);
    expect(h.tx.enteredOperations).toEqual([INSPECT_RETURN_OPERATION_NAMESPACE, RESTOCK_RETURNED_OPERATION_MARKER, INSPECT_RETURN_OPERATION_NAMESPACE]);
  });
});
