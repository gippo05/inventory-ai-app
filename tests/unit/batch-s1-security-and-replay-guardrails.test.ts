import { describe, expect, it } from "vitest";

import {
  CatalogQueryService, asProductId,
  type CatalogPriceHistoryEntry, type CatalogRepository, type ProductView,
} from "../../src/modules/catalog";
import {
  AdjustStock, AdjustStockError, ReceiveStock, ReceiveStockError,
  RELEASE_STOCK_OPERATION_NAMESPACE, ReserveStock, StockReservationError,
  type IdempotencyRecord, type InventoryRepository, type InventoryReturnWriterFactory, type StockReservationRepository,
} from "../../src/modules/inventory";
import {
  APPROVE_REFUND_OPERATION_NAMESPACE, ApproveRefund, CompletePhysicalSale, CompletePhysicalSaleError,
  CREATE_RETURN_OPERATION_NAMESPACE, CreateReturn, CreateWholesaleOrder, CreateWholesaleOrderError,
  InspectReturn, INSPECT_RETURN_OPERATION_NAMESPACE, RECEIVE_RETURN_OPERATION_NAMESPACE, ReceiveReturn,
  RecordOrderPayment, RecordOrderPaymentError, REJECT_REFUND_OPERATION_NAMESPACE, RejectRefund,
  REQUEST_REFUND_OPERATION_NAMESPACE, RequestRefund, ReturnWorkflowError, asOrderId,
  type ReturnRepository, type SalesIdempotencyRecord, type SalesRepository,
} from "../../src/modules/sales";
import type { ExecutionContext } from "../../src/shared/primitives/execution-context";
import { asActorId, asBusinessId, asLocationId, asMembershipId } from "../../src/shared/primitives/identifiers";
import { Money, V1_OPERATING_CURRENCY } from "../../src/shared/primitives/money";
import type { TransactionContext, TransactionManager } from "../../src/shared/primitives/transaction";

interface TrackedTransactions { readonly manager: TransactionManager; readonly calls: () => number }
const actorId = asActorId("00000000-0000-4000-8000-000000000901"), businessId = asBusinessId("00000000-0000-4000-8000-000000000902");
const locationId = asLocationId("00000000-0000-4000-8000-000000000903"), membershipId = asMembershipId("00000000-0000-4000-8000-000000000904");
const orderId = asOrderId("00000000-0000-4000-8000-000000000906"), productId = asProductId("00000000-0000-4000-8000-000000000905");
const refundId = "00000000-0000-4000-8000-000000000910", refundRequestId = "00000000-0000-4000-8000-000000000909";
const returnId = "00000000-0000-4000-8000-000000000907", returnItemId = "00000000-0000-4000-8000-000000000908";
const sampleAt = "2026-12-21T00:00:00.000Z";
const unused = () => Promise.reject(new Error("Unused"));
const php = (minor: number) => Money.fromMinorUnits(BigInt(minor), V1_OPERATING_CURRENCY);
const sampleProduct: ProductView = {
  id: productId, businessId, sku: "SKU-1", name: "Item", category: "Parts", status: "ACTIVE",
  currentCost: php(500), currentRetailPrice: php(900), currentTechnicianPrice: php(750), archivedAt: null, images: [],
};

const makeContext = (role: ExecutionContext["role"]): ExecutionContext => ({ actorId, businessId, locationId, membershipId, role });
function makeTransactions(): TrackedTransactions {
  let count = 0;
  const tx: TransactionContext = { kind: "transaction", driver: {}, query: () => Promise.resolve([]), withOperationScope: (_operation, work) => work(tx) };
  return {
    calls: () => count,
    manager: {
      withinTransaction: (work) => { count += 1; return work(tx); },
      withinActorTransaction: (_actor, work) => { count += 1; return work(tx); },
    },
  };
}

function makeCatalogRepo(entries: readonly CatalogPriceHistoryEntry[], product: ProductView = sampleProduct): CatalogRepository {
  return {
    createProduct: unused, lockProduct: unused, lockProductForCommerce: unused, updateProduct: unused,
    archiveProduct: unused, createBundle: unused, lockBundle: unused, lockBundleForCommerce: unused,
    updateBundle: unused, archiveBundle: unused, replaceBundleComponents: unused,
    listProducts: () => Promise.resolve([product]), getProduct: () => Promise.resolve(product),
    listBundles: () => Promise.resolve([]), getBundle: () => Promise.resolve(null),
    listPriceHistory: () => Promise.resolve(entries),
  };
}

function makeCommittedSalesRepo(outcome: SalesIdempotencyRecord["outcome"]): SalesRepository {
  return {
    claimIdempotency: (input) => Promise.resolve({ kind: "COMMITTED", record: { id: "rec-1", requestFingerprint: input.requestFingerprint, outcome } }),
    completeIdempotency: unused, createOrder: unused, createOrderItems: unused, createPayments: unused,
    lockOrderForWholesale: unused, listOrderPayments: unused, markWholesaleFulfilled: unused,
    markWholesaleCancelled: unused, appendOutboxEvent: unused,
  };
}

function makeCommittedReturnRepo(outcome: SalesIdempotencyRecord["outcome"]): ReturnRepository {
  return {
    ...makeCommittedSalesRepo(outcome),
    listReturnSourceItems: unused, createReturn: unused, findReturnItem: unused, lockReturnItem: unused,
    receiveReturnItem: unused, inspectReturnItem: unused, validateReturnLink: unused,
    createRefundRequest: unused, findRefundRequest: unused, lockRefundRequest: unused,
    listRefundAmounts: unused, decideRefundRequest: unused, createRefund: unused,
  };
}

function makeCommittedInventoryRepo(outcome: IdempotencyRecord["outcome"]): StockReservationRepository {
  const base: InventoryRepository = {
    claimIdempotency: (input) => Promise.resolve({ kind: "COMMITTED", record: { id: "inv-1", requestFingerprint: input.requestFingerprint, outcome } }),
    completeIdempotency: unused, lockOrCreatePosition: unused, savePosition: unused,
    appendStockMovement: unused, appendOutboxEvent: unused,
  };
  return { ...base, findReservationBySource: unused, lockReservationsBySource: unused, createReservation: unused, lockReservation: unused, updateReservationStatus: unused };
}

const unusedReturnWriters: InventoryReturnWriterFactory = { forTransaction: () => ({ restockReturned: unused }) };
const managerProvider = { getExecutionContext: () => Promise.resolve(makeContext("MANAGER")) };
const returnFactory = (outcome: SalesIdempotencyRecord["outcome"]) => ({ forTransaction: () => makeCommittedReturnRepo(outcome) });
const catalogReader = { forTransaction: () => ({ resolveProduct: unused, resolveBundle: unused, resolvePrice: unused }) };
const makePhysicalSale = (outcome: SalesIdempotencyRecord["outcome"]) =>
  new CompletePhysicalSale(managerProvider, makeTransactions().manager, { forTransaction: () => makeCommittedSalesRepo(outcome) }, catalogReader, { forTransaction: () => ({ fulfillAvailable: unused }) });
const makeWholesaleOrder = (outcome: SalesIdempotencyRecord["outcome"]) =>
  new CreateWholesaleOrder(managerProvider, makeTransactions().manager, { forTransaction: () => makeCommittedSalesRepo(outcome) }, catalogReader, { forTransaction: () => ({ reserveWholesale: unused, fulfillWholesaleReservations: unused, releaseWholesaleReservations: unused }) });
const saleCommand = {
  idempotencyKey: "k-sale",
  lines: [{ targetType: "PRODUCT" as const, targetId: productId, quantity: BigInt(1), selectedPriceTier: "RETAIL" as const, expectedBaseUnitPrice: php(100), manualDiscountPerUnit: null }],
  payments: [{ method: "CASH" as const, amount: php(100), externalReference: null }],
};
const wholesaleCommand = {
  idempotencyKey: "k-ws", paymentTerms: "PAY_NOW" as const,
  lines: [{ targetType: "PRODUCT" as const, targetId: productId, quantity: BigInt(1), negotiatedBaseUnitPrice: php(100), manualDiscountPerUnit: null }],
  payments: [{ method: "CASH" as const, amount: php(100), externalReference: null }],
};
const saleOutcomeBase = {
  kind: "COMPLETE_PHYSICAL_SALE", channel: "PHYSICAL_STORE", fulfillmentStatus: "FULFILLED", paymentStatus: "PAID",
  orderId, totalAmount: { minorUnits: "100", currency: "PHP" }, paidAmount: { minorUnits: "100", currency: "PHP" },
  outstandingAmount: { minorUnits: "0", currency: "PHP" }, items: [],
};
const wholesaleOutcomeBase = {
  kind: "CREATE_WHOLESALE_ORDER", channel: "WHOLESALE", fulfillmentStatus: "RESERVED", paymentTerms: "PAY_NOW",
  paymentStatus: "PAID", orderId, totalAmount: { minorUnits: "100", currency: "PHP" }, paidAmount: { minorUnits: "100", currency: "PHP" },
  outstandingAmount: { minorUnits: "0", currency: "PHP" }, items: [],
};

describe("S1-01 CatalogQueryService role-based redaction", () => {
  const effectiveAt = new Date(sampleAt);
  const history: readonly CatalogPriceHistoryEntry[] = [
    { revision: BigInt(1), priceKind: "PRODUCT_COST", money: php(500), effectiveAt },
    { revision: BigInt(2), priceKind: "PRODUCT_RETAIL_PRICE", money: php(900), effectiveAt },
    { revision: BigInt(3), priceKind: "PRODUCT_TECHNICIAN_PRICE", money: php(750), effectiveAt },
  ];

  it("hides PRODUCT_COST history and currentCost from CASHIER while preserving retail and technician prices", async () => {
    const repo = makeCatalogRepo(history);
    const service = new CatalogQueryService({ getExecutionContext: () => Promise.resolve(makeContext("CASHIER")) }, makeTransactions().manager, { forTransaction: () => repo });
    const rows = await service.priceHistory(businessId, { kind: "PRODUCT", id: productId });
    expect(rows.map((row) => row.priceKind)).toEqual(["PRODUCT_RETAIL_PRICE", "PRODUCT_TECHNICIAN_PRICE"]);
    expect((await service.listProducts(businessId))[0]?.currentCost).toBeNull();
    expect((await service.getProduct(businessId, productId))?.currentCost).toBeNull();
  });

  it("preserves PRODUCT_COST history and currentCost for OWNER and MANAGER", async () => {
    const repo = makeCatalogRepo(history);
    await Promise.all((["OWNER", "MANAGER"] as const).map(async (role) => {
      const service = new CatalogQueryService({ getExecutionContext: () => Promise.resolve(makeContext(role)) }, makeTransactions().manager, { forTransaction: () => repo });
      const rows = await service.priceHistory(businessId, { kind: "PRODUCT", id: productId });
      expect(rows.map((row) => row.priceKind)).toEqual(["PRODUCT_COST", "PRODUCT_RETAIL_PRICE", "PRODUCT_TECHNICIAN_PRICE"]);
      expect((await service.getProduct(businessId, productId))?.currentCost?.equals(php(500))).toBe(true);
    }));
  });
});

describe("S1-02 InspectReturn and RequestRefund outcome guardrails", () => {
  it("rejects corrupt InspectReturn and RequestRefund outcomes with INVALID_STATE", async () => {
    const inspectMissingQty = new InspectReturn(managerProvider, makeTransactions().manager, returnFactory({
      operation: INSPECT_RETURN_OPERATION_NAMESPACE, result: { returnId, returnItemId, orderId, state: "RECEIVED", transitionedAt: sampleAt },
    }), unusedReturnWriters);
    await expect(inspectMissingQty.execute({ returnId, returnItemId, sellableQuantity: BigInt(1), unsellableQuantity: BigInt(0), idempotencyKey: "k-inspect" }))
      .rejects.toMatchObject({ name: ReturnWorkflowError.name, code: "INVALID_STATE" });

    const requestBadStatus = new RequestRefund(managerProvider, makeTransactions().manager, returnFactory({
      operation: REQUEST_REFUND_OPERATION_NAMESPACE, result: { orderId, refundRequestId, status: "APPROVED", amount: { minorUnits: "abc", currency: "PHP" }, at: sampleAt },
    }), unusedReturnWriters);
    await expect(requestBadStatus.execute({ orderId, amount: php(500), reason: "damaged", idempotencyKey: "k-req" }))
      .rejects.toMatchObject({ name: ReturnWorkflowError.name, code: "INVALID_STATE" });
  });
});

describe("S1-02 CreateReturn, ReceiveReturn, ApproveRefund, and RejectRefund replay guards", () => {
  it("handles null-prototype ReceiveReturn replay and rejects corrupt CreateReturn, ApproveRefund, and RejectRefund outcomes", async () => {
    const nullProtoResult = Object.assign(Object.create(null), { returnId, returnItemId, orderId, state: "RECEIVED", transitionedAt: sampleAt });
    const nullProtoEnvelope = Object.assign(Object.create(null), { operation: RECEIVE_RETURN_OPERATION_NAMESPACE, result: nullProtoResult });
    const receive = new ReceiveReturn(managerProvider, makeTransactions().manager, returnFactory(nullProtoEnvelope), unusedReturnWriters);
    expect(await receive.execute({ returnId, returnItemId, idempotencyKey: "k-recv" }))
      .toEqual({ returnId, returnItemId, orderId, state: "RECEIVED", transitionedAt: sampleAt });

    const badCreate = new CreateReturn(managerProvider, makeTransactions().manager, returnFactory({
      operation: CREATE_RETURN_OPERATION_NAMESPACE, result: { returnId, orderId, recordedAt: sampleAt, items: [] },
    }), unusedReturnWriters);
    await expect(badCreate.execute({ orderId, reason: "defect", items: [{ orderItemId: returnItemId, quantity: BigInt(1) }], idempotencyKey: "k-create" }))
      .rejects.toMatchObject({ code: "INVALID_STATE" });

    const badApprove = new ApproveRefund(managerProvider, makeTransactions().manager, returnFactory({
      operation: APPROVE_REFUND_OPERATION_NAMESPACE, result: { orderId, refundRequestId, status: "APPROVED", amount: { minorUnits: "500", currency: "PHP" }, at: sampleAt },
    }), unusedReturnWriters);
    await expect(badApprove.execute({ refundRequestId, idempotencyKey: "k-app" })).rejects.toMatchObject({ code: "INVALID_STATE" });

    const badReject = new RejectRefund(managerProvider, makeTransactions().manager, returnFactory({
      operation: REJECT_REFUND_OPERATION_NAMESPACE, result: { orderId, refundRequestId, status: "REJECTED", refundId, amount: { minorUnits: "500", currency: "PHP" }, at: sampleAt },
    }), unusedReturnWriters);
    await expect(badReject.execute({ refundRequestId, idempotencyKey: "k-rej" })).rejects.toMatchObject({ code: "INVALID_STATE" });
  });
});

describe("S1-02 return and refund replay serialization parity", () => {
  it("preserves exact byte-for-byte writer property order across all six return and refund replays", async () => {
    const expected = [
      { returnId, orderId, recordedAt: sampleAt, items: [{ returnItemId, orderItemId: returnItemId, quantity: "1", state: "RECORDED" as const }] },
      { returnId, returnItemId, orderId, state: "RECEIVED" as const, transitionedAt: sampleAt },
      { returnId, returnItemId, orderId, state: "INSPECTED" as const, transitionedAt: sampleAt, sellableQuantity: "1", unsellableQuantity: "0" },
      { orderId, refundRequestId, status: "PENDING" as const, amount: { minorUnits: "500", currency: "PHP" }, at: sampleAt },
      { orderId, refundRequestId, status: "APPROVED" as const, refundId, amount: { minorUnits: "500", currency: "PHP" }, at: sampleAt },
      { orderId, refundRequestId, status: "REJECTED" as const, amount: { minorUnits: "500", currency: "PHP" }, at: sampleAt },
    ] as const;
    const reversed = expected.map((entry) => Object.fromEntries(Object.entries(entry).toReversed()));
    const replays = await Promise.all([
      new CreateReturn(managerProvider, makeTransactions().manager, returnFactory({ operation: CREATE_RETURN_OPERATION_NAMESPACE, result: reversed[0] }), unusedReturnWriters)
        .execute({ orderId, reason: "defect", items: [{ orderItemId: returnItemId, quantity: BigInt(1) }], idempotencyKey: "k-create-ok" }),
      new ReceiveReturn(managerProvider, makeTransactions().manager, returnFactory({ operation: RECEIVE_RETURN_OPERATION_NAMESPACE, result: reversed[1] }), unusedReturnWriters)
        .execute({ returnId, returnItemId, idempotencyKey: "k-receive-ok" }),
      new InspectReturn(managerProvider, makeTransactions().manager, returnFactory({ operation: INSPECT_RETURN_OPERATION_NAMESPACE, result: reversed[2] }), unusedReturnWriters)
        .execute({ returnId, returnItemId, sellableQuantity: BigInt(1), unsellableQuantity: BigInt(0), idempotencyKey: "k-inspect-ok" }),
      new RequestRefund(managerProvider, makeTransactions().manager, returnFactory({ operation: REQUEST_REFUND_OPERATION_NAMESPACE, result: reversed[3] }), unusedReturnWriters)
        .execute({ orderId, amount: php(500), reason: "damaged", idempotencyKey: "k-req-ok" }),
      new ApproveRefund(managerProvider, makeTransactions().manager, returnFactory({ operation: APPROVE_REFUND_OPERATION_NAMESPACE, result: reversed[4] }), unusedReturnWriters)
        .execute({ refundRequestId, idempotencyKey: "k-approve-ok" }),
      new RejectRefund(managerProvider, makeTransactions().manager, returnFactory({ operation: REJECT_REFUND_OPERATION_NAMESPACE, result: reversed[5] }), unusedReturnWriters)
        .execute({ refundRequestId, idempotencyKey: "k-reject-ok" }),
    ]);
    expect(replays.map((value) => JSON.stringify(value))).toEqual(expected.map((value) => JSON.stringify(value)));
  });
});

describe("S1-03 RecordOrderPayment externalReference validation and replay", () => {
  it("rejects malformed non-string externalReference before entering a transaction and rejects corrupt payment replay", async () => {
    const tx = makeTransactions();
    const command = new RecordOrderPayment(managerProvider, tx.manager, { forTransaction: () => makeCommittedSalesRepo(null) });
    await Promise.all([JSON.parse('{"length":201}'), JSON.parse("12345"), JSON.parse("true")].map((badRef) =>
      expect(command.execute({ orderId, idempotencyKey: "k-pay", method: "CASH", amount: php(500), externalReference: badRef }))
        .rejects.toMatchObject({ name: RecordOrderPaymentError.name, code: "INVALID_STATE" })));
    expect(tx.calls()).toBe(0);

    const corruptReplay = new RecordOrderPayment(managerProvider, makeTransactions().manager, {
      forTransaction: () => makeCommittedSalesRepo({
        kind: "RECORD_ORDER_PAYMENT", channel: "WHOLESALE", fulfillmentStatus: "RESERVED", paymentTerms: "COD",
        paymentStatus: "PAID", orderId, totalAmount: { minorUnits: "500", currency: "PHP" },
        paidAmount: { minorUnits: "500", currency: "PHP" }, outstandingAmount: { minorUnits: "0", currency: "PHP" },
        payment: { id: returnId, method: "CASH", amount: { minorUnits: "500", currency: "PHP" }, externalReference: 123, recordedAt: sampleAt },
      }),
    });
    await expect(corruptReplay.execute({ orderId, idempotencyKey: "k-pay-replay", method: "CASH", amount: php(500), externalReference: null }))
      .rejects.toMatchObject({ name: RecordOrderPaymentError.name, code: "INVALID_STATE" });
  });
});

describe("S1-05 sales replay timestamp guards", () => {
  it("rejects corrupt timestamps in CompletePhysicalSale and CreateWholesaleOrder replays", async () => {
    await expect(makePhysicalSale({ ...saleOutcomeBase, completedAt: "not-a-timestamp", payments: [] }).execute(saleCommand))
      .rejects.toMatchObject({ name: CompletePhysicalSaleError.name, code: "INVALID_STATE" });
    await expect(makeWholesaleOrder({ ...wholesaleOutcomeBase, createdAt: "invalid-date", payments: [] }).execute(wholesaleCommand))
      .rejects.toMatchObject({ name: CreateWholesaleOrderError.name, code: "INVALID_STATE" });
  });

  it("rejects nested persisted payments with numeric externalReference or invalid fields in CompletePhysicalSale and CreateWholesaleOrder replays", async () => {
    const corruptPayments = [
      { method: "CASH", amount: { minorUnits: "100", currency: "PHP" }, externalReference: 12345 }, { method: "CRYPTO", amount: { minorUnits: "100", currency: "PHP" }, externalReference: null },
      { method: "CASH", amount: { minorUnits: "0", currency: "PHP" }, externalReference: null }, { method: "CASH", amount: { minorUnits: "100", currency: "USD" }, externalReference: null },
    ];
    await Promise.all(corruptPayments.map(async (payment) => {
      await expect(makePhysicalSale({ ...saleOutcomeBase, completedAt: sampleAt, payments: [payment] }).execute(saleCommand)).rejects.toMatchObject({ name: CompletePhysicalSaleError.name, code: "INVALID_STATE" });
      await expect(makeWholesaleOrder({ ...wholesaleOutcomeBase, createdAt: sampleAt, payments: [payment] }).execute(wholesaleCommand)).rejects.toMatchObject({ name: CreateWholesaleOrderError.name, code: "INVALID_STATE" });
    }));
  });
});

describe("S1-05 inventory replay quantity and operationNamespace guards", () => {
  it("rejects non-numeric quantities and mismatched operationNamespace in inventory replays", async () => {
    const catalogFactory = { forTransaction: () => makeCatalogRepo([]) };
    const badReceive = new ReceiveStock(managerProvider, makeTransactions().manager, {
      forTransaction: () => makeCommittedInventoryRepo({
        kind: "RECEIVE_STOCK", operationNamespace: "inventory.receive-stock", businessId, locationId, productId,
        inventoryPositionId: returnId, stockMovementId: returnItemId, idempotencyKey: "k-rs", actorId,
        receivedQuantity: "not-a-number", onHandQuantity: "10", reservedQuantity: "0", availableQuantity: "10",
      }),
    }, catalogFactory);
    await expect(badReceive.execute({ businessId, locationId, productId, quantity: BigInt(5), idempotencyKey: "k-rs" }))
      .rejects.toMatchObject({ name: ReceiveStockError.name, code: "INVALID_STATE" });

    const badAdjust = new AdjustStock(managerProvider, makeTransactions().manager, {
      forTransaction: () => makeCommittedInventoryRepo({
        kind: "ADJUST_STOCK", operationNamespace: "inventory.adjust-stock", businessId, locationId, productId,
        inventoryPositionId: returnId, stockMovementId: returnItemId, idempotencyKey: "k-adj", actorId,
        quantityDelta: "bad-int", onHandQuantity: "10", reservedQuantity: "0", availableQuantity: "10",
      }),
    }, catalogFactory);
    await expect(badAdjust.execute({ businessId, locationId, productId, quantityDelta: BigInt(1), idempotencyKey: "k-adj" }))
      .rejects.toMatchObject({ name: AdjustStockError.name, code: "INVALID_STATE" });

    const badReserve = new ReserveStock(managerProvider, makeTransactions().manager, {
      forTransaction: () => makeCommittedInventoryRepo({
        kind: "STOCK_RESERVATION", operationNamespace: RELEASE_STOCK_OPERATION_NAMESPACE, businessId, locationId, productId,
        reservationId: returnId, quantity: "5", sourceNamespace: "sales", sourceReference: orderId,
        sourceLineReference: null, status: "ACTIVE", stockMovementId: null, idempotencyKey: "k-res", actorId,
        onHandQuantity: "10", reservedQuantity: "5", availableQuantity: "5",
      }),
    }, catalogFactory);
    await expect(badReserve.execute({
      businessId, locationId, productId, quantity: BigInt(5), sourceNamespace: "sales",
      sourceReference: orderId, sourceLineReference: null, idempotencyKey: "k-res",
    })).rejects.toMatchObject({ name: StockReservationError.name, code: "INVALID_STATE" });
  });
});
