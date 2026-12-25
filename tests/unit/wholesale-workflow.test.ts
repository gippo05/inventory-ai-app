import { describe, expect, it } from "vitest";

import {
  CancelWholesaleOrder,
  CreateWholesaleOrder,
  CreateWholesaleOrderError,
  FulfillWholesaleOrder,
  RecordOrderPayment,
  type CreateWholesaleOrderCommand,
  type FulfillWholesaleOrderCommand,
  type SalesIdempotencyClaim,
  type SalesOrderInsert,
  type SalesOrderItemInsert,
  type SalesOutboxInsert,
  type SalesPaymentInsert,
  type SalesRepository,
  type SalesRepositoryFactory,
  SalesRepositoryError,
} from "../../src/modules/sales";
import type {
  CatalogCommerceBundleTarget,
  CatalogCommerceProductTarget,
  CatalogCommerceReader,
  CatalogCommerceReaderFactory,
} from "../../src/modules/catalog";
import type {
  FulfillWholesaleReservationsCommand,
  ReleaseWholesaleReservationsCommand,
  ReserveWholesaleStockCommand,
  WholesaleInventoryCommerceWriter,
  WholesaleInventoryCommerceWriterFactory,
  WholesaleReservationCommitment,
} from "../../src/modules/inventory";
import type { Clock } from "../../src/shared/primitives/clock";
import type { ExecutionContext } from "../../src/shared/primitives/execution-context";
import { asActorId, asBusinessId, asLocationId, asMembershipId } from "../../src/shared/primitives/identifiers";
import { Money } from "../../src/shared/primitives/money";
import type { TransactionContext, TransactionManager, TransactionOperation, TransactionQuery } from "../../src/shared/primitives/transaction";
import { asBundleId, asProductId } from "../../src/modules/catalog";
import { asOrderId, asPaymentId, type OrderId } from "../../src/modules/sales";
import type { Order, PaymentRecord } from "../../src/modules/sales";

const actorId = asActorId("11111111-1111-1111-1111-111111111111");
const businessId = asBusinessId("22222222-2222-2222-2222-222222222222");
const locationId = asLocationId("33333333-3333-3333-3333-333333333333");
const membershipId = asMembershipId("44444444-4444-4444-4444-444444444444");
const sharedTargetId = "55555555-5555-5555-5555-555555555555";
const productId = asProductId(sharedTargetId);
const bundleId = asBundleId(sharedTargetId);

const php = (minor: number | string) => Money.fromMinorUnits(BigInt(minor), "PHP");

class FakeTransaction implements TransactionContext {
  readonly kind = "transaction" as const;
  readonly driver = {};
  salesMarker = "";
  inventoryMarker = "";

  query: TransactionQuery["query"] = (statement, parameters = []) => {
    if (statement.includes("current_setting")) {
      return Promise.resolve([{ value: parameters[0] === "request.inventory_internal_operation" ? this.inventoryMarker : this.salesMarker }]);
    }
    if (statement.includes("set_config")) {
      const setting = parameters[0];
      const value = parameters[1];
      if (setting === "request.inventory_internal_operation") this.inventoryMarker = String(value ?? "");
      if (setting === "request.sales_internal_operation") this.salesMarker = String(value ?? "");
    }
    return Promise.resolve([]);
  };

  withOperationScope<T>(_operation: TransactionOperation, work: (scopedContext: TransactionContext) => Promise<T>): Promise<T> {
    return work(this);
  }
}

class FakeTransactionManager implements TransactionManager {
  readonly transaction = new FakeTransaction();

  async withinTransaction<T>(work: (context: TransactionContext) => Promise<T>): Promise<T> {
    return await work(this.transaction);
  }

  async withinActorTransaction<T>(_actor: typeof actorId, work: (context: TransactionContext) => Promise<T>): Promise<T> {
    return await work(this.transaction);
  }
}

class FakeSalesRepository implements SalesRepository {
  readonly orders: SalesOrderInsert[] = [];
  readonly items: SalesOrderItemInsert[] = [];
  readonly payments: SalesPaymentInsert[] = [];
  readonly outbox: SalesOutboxInsert[] = [];
  private readonly committed = new Map<string, { fingerprint: string; outcome: unknown }>();
  private pending: { key: string; fingerprint: string } | null = null;

  claimIdempotency(input: { operationNamespace: string; idempotencyKey: string; requestFingerprint: string }): Promise<SalesIdempotencyClaim> {
    const key = `${input.operationNamespace}:${input.idempotencyKey}`;
    const existing = this.committed.get(key);
    if (existing) {
      if (existing.fingerprint !== input.requestFingerprint) return Promise.reject(new SalesRepositoryError("IDEMPOTENCY_CONFLICT"));
      return Promise.resolve({
        kind: "COMMITTED",
        record: { id: "66666666-6666-6666-6666-666666666666", requestFingerprint: existing.fingerprint, outcome: existing.outcome },
      });
    }
    this.pending = { key, fingerprint: input.requestFingerprint };
    return Promise.resolve({ kind: "CLAIMED", recordId: "66666666-6666-6666-6666-666666666666" });
  }

  completeIdempotency: SalesRepository["completeIdempotency"] = (_recordId, outcome) => {
    if (!this.pending) return Promise.reject(new SalesRepositoryError("INVALID_STATE"));
    this.committed.set(this.pending.key, { fingerprint: this.pending.fingerprint, outcome });
    this.pending = null;
    return Promise.resolve();
  };

  createOrder(input: SalesOrderInsert): Promise<void> { this.orders.push(input); return Promise.resolve(); }
  createOrderItems(input: readonly SalesOrderItemInsert[]): Promise<void> { this.items.push(...input); return Promise.resolve(); }
  createPayments(input: readonly SalesPaymentInsert[]): Promise<void> { this.payments.push(...input); return Promise.resolve(); }

  lockOrderForWholesale(_businessId: typeof businessId, _locationId: typeof locationId, orderId: OrderId): Promise<Order | null> {
    const order = this.orders.find((candidate) => candidate.id === orderId);
    return Promise.resolve(order ? { ...order } : null);
  }

  listOrderPayments(_businessId: typeof businessId, orderId: OrderId): Promise<readonly PaymentRecord[]> {
    return Promise.resolve(this.payments.flatMap((payment) => payment.orderId === orderId ? [{
      method: payment.method,
      amount: payment.amount,
      externalReference: payment.externalReference,
    }] : []));
  }

  markWholesaleFulfilled(_businessId: typeof businessId, _locationId: typeof locationId, orderId: OrderId, fulfilledAt: Date): Promise<void> {
    const order = this.orders.find((candidate) => candidate.id === orderId);
    if (!order || order.channel !== "WHOLESALE" || order.fulfillmentStatus !== "RESERVED") return Promise.reject(new SalesRepositoryError("INVALID_STATE"));
    const index = this.orders.indexOf(order);
    this.orders[index] = { ...order, fulfillmentStatus: "FULFILLED", fulfilledAt };
    return Promise.resolve();
  }

  markWholesaleCancelled(_businessId: typeof businessId, _locationId: typeof locationId, orderId: OrderId): Promise<void> {
    const order = this.orders.find((candidate) => candidate.id === orderId);
    if (!order || order.channel !== "WHOLESALE" || order.fulfillmentStatus !== "RESERVED") return Promise.reject(new SalesRepositoryError("INVALID_STATE"));
    const index = this.orders.indexOf(order);
    this.orders[index] = { ...order, fulfillmentStatus: "CANCELLED", fulfilledAt: null };
    return Promise.resolve();
  }

  appendOutboxEvent(input: SalesOutboxInsert): Promise<void> { this.outbox.push(input); return Promise.resolve(); }
}

class FakeCatalogReader implements CatalogCommerceReader {
  constructor(
    private readonly productTarget: CatalogCommerceProductTarget,
    private readonly bundleTarget: CatalogCommerceBundleTarget,
  ) {}

  resolveProduct(_businessId: typeof businessId, targetId: typeof productId): Promise<CatalogCommerceProductTarget | null> {
    return Promise.resolve(targetId === productId ? this.productTarget : null);
  }

  resolveBundle(_businessId: typeof businessId, targetId: typeof bundleId): Promise<CatalogCommerceBundleTarget | null> {
    return Promise.resolve(targetId === bundleId ? this.bundleTarget : null);
  }

  resolvePrice(): Promise<null> { return Promise.resolve(null); }
}

class FakeWholesaleInventoryWriter implements WholesaleInventoryCommerceWriter {
  readonly reservations: ReserveWholesaleStockCommand[] = [];
  readonly fulfillments: FulfillWholesaleReservationsCommand[] = [];
  readonly releases: ReleaseWholesaleReservationsCommand[] = [];
  failReservation = false;

  reserveWholesale(command: ReserveWholesaleStockCommand): Promise<readonly WholesaleReservationCommitment[]> {
    if (this.failReservation) return Promise.reject(new Error("insufficient"));
    this.reservations.push(command);
    return Promise.resolve([]);
  }

  fulfillWholesaleReservations(command: FulfillWholesaleReservationsCommand): Promise<readonly WholesaleReservationCommitment[]> {
    this.fulfillments.push(command);
    return Promise.resolve([]);
  }

  releaseWholesaleReservations(command: ReleaseWholesaleReservationsCommand): Promise<readonly WholesaleReservationCommitment[]> {
    this.releases.push(command);
    return Promise.resolve([]);
  }
}

const fixedClock: Clock = { now: () => new Date("2026-09-01T00:00:00.000Z") };

function context(role: "OWNER" | "MANAGER" | "CASHIER"): ExecutionContext {
  return { actorId, businessId, locationId, membershipId, role };
}

function targets() {
  return {
    product: {
      targetType: "PRODUCT",
      productId,
      businessId,
      name: "Shared Product",
      sku: "PRODUCT-1",
      currentRetailPrice: php(999),
      currentTechnicianPrice: php(888),
      currentCost: php(300),
    } satisfies CatalogCommerceProductTarget,
    bundle: {
      targetType: "BUNDLE",
      bundleId,
      businessId,
      name: "Shared Bundle",
      sku: "BUNDLE-1",
      currentRetailPrice: php(1999),
      currentTechnicianPrice: php(1777),
      currentCost: null,
      components: [{ productId, requiredQuantity: BigInt(2) }],
    } satisfies CatalogCommerceBundleTarget,
  };
}

function createCommand(overrides: Partial<CreateWholesaleOrderCommand> = {}): CreateWholesaleOrderCommand {
  return {
    idempotencyKey: "create-1",
    paymentTerms: "COD",
    lines: [{
      targetType: "PRODUCT",
      targetId: productId,
      quantity: BigInt(2),
      negotiatedBaseUnitPrice: php(1234),
      manualDiscountPerUnit: php(34),
    }],
    payments: [],
    ...overrides,
  };
}

function salesService(
  role: "OWNER" | "MANAGER" | "CASHIER",
  sales: FakeSalesRepository,
  inventory: FakeWholesaleInventoryWriter,
  transactions = new FakeTransactionManager(),
) {
  const { product, bundle } = targets();
  const readers: CatalogCommerceReaderFactory = { forTransaction: () => new FakeCatalogReader(product, bundle) };
  const repositories: SalesRepositoryFactory = { forTransaction: () => sales };
  const inventoryWriters: WholesaleInventoryCommerceWriterFactory = { forTransaction: () => inventory };
  const contexts = { getExecutionContext: () => Promise.resolve(context(role)) };
  return {
    create: new CreateWholesaleOrder(contexts, transactions, repositories, readers, inventoryWriters, fixedClock),
    fulfill: new FulfillWholesaleOrder(contexts, transactions, repositories, inventoryWriters, fixedClock),
    cancel: new CancelWholesaleOrder(contexts, transactions, repositories, inventoryWriters, fixedClock),
    record: new RecordOrderPayment(contexts, transactions, repositories, fixedClock),
    transactions,
  };
}

function seedOrder(sales: FakeSalesRepository, status: "RESERVED" | "FULFILLED" | "CANCELLED" = "RESERVED", paymentAmount: number | null = null): OrderId {
  const orderId = asOrderId("77777777-7777-4777-8777-777777777777");
  sales.orders.push({
    id: orderId,
    businessId,
    locationId,
    channel: "WHOLESALE",
    paymentTerms: "COD",
    fulfillmentStatus: status,
    totalAmount: php(1000),
    createdBy: actorId,
    createdAt: fixedClock.now(),
    fulfilledAt: status === "FULFILLED" ? fixedClock.now() : null,
  });
  if (paymentAmount !== null) {
    sales.payments.push({
      id: asPaymentId("88888888-8888-4888-8888-888888888888"),
      orderId,
      businessId,
      method: "GCASH",
      amount: php(paymentAmount),
      externalReference: null,
      recordedBy: actorId,
      recordedAt: fixedClock.now(),
    });
  }
  return orderId;
}

describe("CreateWholesaleOrder", () => {
  it("uses the negotiated PHP price, fixed discount, null tier, and exact COD payment derivation", async () => {
    const sales = new FakeSalesRepository();
    const inventory = new FakeWholesaleInventoryWriter();
    const { create } = salesService("MANAGER", sales, inventory);

    const result = await create.execute(createCommand({
      payments: [{ method: "GCASH", amount: php(1200), externalReference: "ref-1" }],
    }));

    expect(result.totalAmount).toEqual(php(2400));
    expect(result.paidAmount).toEqual(php(1200));
    expect(result.outstandingAmount).toEqual(php(1200));
    expect(result.paymentStatus).toBe("PARTIALLY_PAID");
    expect(result.items[0]).toMatchObject({
      targetType: "PRODUCT",
      selectedPriceTier: null,
      baseUnitPrice: php(1234),
      manualDiscountPerUnit: php(34),
      finalUnitPrice: php(1200),
      lineTotal: php(2400),
      bundleComponentsSnapshot: null,
    });
    expect(inventory.reservations[0]?.demands).toEqual([{ productId, quantity: BigInt(2), sourceLineReference: expect.any(String) }]);
  });

  it("keeps Product and Bundle identity typed when UUIDs collide", async () => {
    const sales = new FakeSalesRepository();
    const inventory = new FakeWholesaleInventoryWriter();
    const { create } = salesService("OWNER", sales, inventory);
    const result = await create.execute(createCommand({
      idempotencyKey: "same-uuid",
      paymentTerms: "CREDIT_AR",
      lines: [
        { targetType: "PRODUCT", targetId: productId, quantity: BigInt(1), negotiatedBaseUnitPrice: php(100), manualDiscountPerUnit: php(0) },
        { targetType: "BUNDLE", targetId: bundleId, quantity: BigInt(1), negotiatedBaseUnitPrice: php(200), manualDiscountPerUnit: php(0) },
      ],
    }));

    expect(result.items.map((item) => item.targetType)).toEqual(["PRODUCT", "BUNDLE"]);
    expect(result.items[1]?.bundleComponentsSnapshot).toEqual([{ productId: sharedTargetId, requiredQuantity: BigInt(2) }]);
    expect(inventory.reservations[0]?.demands.map((demand) => demand.quantity)).toEqual([BigInt(1), BigInt(2)]);
  });

  it.each([
    ["underpay", [{ method: "CASH", amount: php(2399), externalReference: null }], "INSUFFICIENT_PAYMENT"],
    ["overpay", [{ method: "CASH", amount: php(2401), externalReference: null }], "OVERPAYMENT_NOT_SUPPORTED"],
  ] as const)("rejects PAY_NOW %s before authoritative effects", async (_label, payments, code) => {
    const sales = new FakeSalesRepository();
    const inventory = new FakeWholesaleInventoryWriter();
    const { create } = salesService("OWNER", sales, inventory);
    await expect(create.execute(createCommand({ paymentTerms: "PAY_NOW", payments }))).rejects.toMatchObject({ code });
    expect(sales.orders).toHaveLength(0);
    expect(inventory.reservations).toHaveLength(0);
  });

  it("denies Cashier creation and invalid payment terms/methods", async () => {
    const cashierSales = new FakeSalesRepository();
    const cashierInventory = new FakeWholesaleInventoryWriter();
    await expect(salesService("CASHIER", cashierSales, cashierInventory).create.execute(createCommand())).rejects.toBeInstanceOf(CreateWholesaleOrderError);
    await expect(salesService("OWNER", new FakeSalesRepository(), new FakeWholesaleInventoryWriter()).create.execute(
      createCommand({ paymentTerms: JSON.parse('"NOT_A_TERM"') }),
    )).rejects.toMatchObject({ code: "INVALID_PAYMENT_TERMS" });
    await expect(salesService("OWNER", new FakeSalesRepository(), new FakeWholesaleInventoryWriter()).create.execute(
      createCommand({ payments: [{ method: JSON.parse('"COD"'), amount: php(1), externalReference: null }] }),
    )).rejects.toMatchObject({ code: "INVALID_PAYMENT_METHOD" });
  });

  it("restores the Sales marker on a failed reservation in the same transaction", async () => {
    const sales = new FakeSalesRepository();
    const inventory = new FakeWholesaleInventoryWriter();
    inventory.failReservation = true;
    const { create, transactions } = salesService("OWNER", sales, inventory);
    await expect(create.execute(createCommand())).rejects.toMatchObject({ code: "PERSISTENCE_FAILED" });
    expect(transactions.transaction.salesMarker).toBe("");
  });
});

describe("FulfillWholesaleOrder and CancelWholesaleOrder", () => {
  it("fulfills an unpaid RESERVED order without coupling payment state to fulfillment", async () => {
    const sales = new FakeSalesRepository();
    const inventory = new FakeWholesaleInventoryWriter();
    const orderId = seedOrder(sales);
    const { fulfill, transactions } = salesService("MANAGER", sales, inventory);

    const result = await fulfill.execute({ orderId, idempotencyKey: "fulfill-1" });

    expect(result.fulfillmentStatus).toBe("FULFILLED");
    expect(result.paymentStatus).toBe("UNPAID");
    expect(inventory.fulfillments[0]).toMatchObject({ sourceReference: orderId, idempotencyKey: "fulfill-1" });
    expect(sales.outbox[0]?.eventType).toBe("sales.wholesale_order_fulfilled.v1");
    expect(transactions.transaction.salesMarker).toBe("");
  });

  it("cancels only RESERVED orders and leaves actual payments intact", async () => {
    const sales = new FakeSalesRepository();
    const inventory = new FakeWholesaleInventoryWriter();
    const orderId = seedOrder(sales, "RESERVED", 400);
    const { cancel } = salesService("OWNER", sales, inventory);

    const result = await cancel.execute({ orderId, idempotencyKey: "cancel-1" });

    expect(result.fulfillmentStatus).toBe("CANCELLED");
    expect(result.paymentStatus).toBe("PARTIALLY_PAID");
    expect(inventory.releases[0]?.sourceReference).toBe(orderId);
    expect(inventory.fulfillments).toHaveLength(0);
    expect(sales.payments).toHaveLength(1);
    expect(sales.outbox[0]?.eventType).toBe("sales.wholesale_order_cancelled.v1");
  });

  it("rejects terminal lifecycle transitions", async () => {
    const sales = new FakeSalesRepository();
    const inventory = new FakeWholesaleInventoryWriter();
    const orderId = seedOrder(sales, "FULFILLED");
    const { fulfill, cancel } = salesService("MANAGER", sales, inventory);

    await expect(fulfill.execute({ orderId, idempotencyKey: "fulfill-terminal" })).rejects.toMatchObject({ code: "INVALID_FULFILLMENT_STATE" });
    await expect(cancel.execute({ orderId, idempotencyKey: "cancel-terminal" })).rejects.toMatchObject({ code: "INVALID_FULFILLMENT_STATE" });
  });

  it("replays an identical lifecycle idempotency key", async () => {
    const sales = new FakeSalesRepository();
    const inventory = new FakeWholesaleInventoryWriter();
    const orderId = seedOrder(sales);
    const { fulfill } = salesService("MANAGER", sales, inventory);
    const command: FulfillWholesaleOrderCommand = { orderId, idempotencyKey: "fulfill-replay" };

    const first = await fulfill.execute(command);
    const second = await fulfill.execute(command);

    expect(second).toEqual(first);
    expect(inventory.fulfillments).toHaveLength(1);
  });
});

describe("RecordOrderPayment", () => {
  it("records a partial then final actual Payment and derives the balance", async () => {
    const sales = new FakeSalesRepository();
    const inventory = new FakeWholesaleInventoryWriter();
    const orderId = seedOrder(sales, "RESERVED");
    const { record } = salesService("MANAGER", sales, inventory);

    const partial = await record.execute({ orderId, idempotencyKey: "payment-partial", method: "CASH", amount: php(700), externalReference: "receipt-700" });
    expect(partial).toMatchObject({ paymentTerms: "COD", fulfillmentStatus: "RESERVED", paidAmount: php(700), outstandingAmount: php(300), paymentStatus: "PARTIALLY_PAID" });
    const final = await record.execute({ orderId, idempotencyKey: "payment-final", method: "BANK_TRANSFER", amount: php(300), externalReference: "bank-300" });
    expect(final).toMatchObject({ paidAmount: php(1000), outstandingAmount: php(0), paymentStatus: "PAID" });
    expect(sales.payments).toHaveLength(2);
    expect(sales.outbox.map((event) => event.eventType)).toEqual(["sales.order_payment_recorded.v1", "sales.order_payment_recorded.v1"]);
    expect(sales.outbox[0]?.operationNamespace).toBe("sales.record-order-payment");
  });

  it("denies Cashier access and rejects ineligible Orders without effects", async () => {
    const cashierSales = new FakeSalesRepository();
    const cashierInventory = new FakeWholesaleInventoryWriter();
    const cashierOrderId = seedOrder(cashierSales);
    await expect(salesService("CASHIER", cashierSales, cashierInventory).record.execute({ orderId: cashierOrderId, idempotencyKey: "cashier-payment", method: "CASH", amount: php(100) })).rejects.toMatchObject({ code: "NOT_AUTHORIZED" });
    expect(cashierSales.payments).toHaveLength(0);

    const payNowSales = new FakeSalesRepository();
    const payNowOrderId = seedOrder(payNowSales);
    const payNow = payNowSales.orders[0]!;
    payNowSales.orders[0] = { ...payNow, paymentTerms: "PAY_NOW" };
    await expect(salesService("MANAGER", payNowSales, new FakeWholesaleInventoryWriter()).record.execute({ orderId: payNowOrderId, idempotencyKey: "pay-now-payment", method: "CASH", amount: php(100) })).rejects.toMatchObject({ code: "INVALID_PAYMENT_TERMS" });

    const cancelledSales = new FakeSalesRepository();
    const cancelledOrderId = seedOrder(cancelledSales, "CANCELLED");
    await expect(salesService("MANAGER", cancelledSales, new FakeWholesaleInventoryWriter()).record.execute({ orderId: cancelledOrderId, idempotencyKey: "cancelled-payment", method: "CASH", amount: php(100) })).rejects.toMatchObject({ code: "INVALID_FULFILLMENT_STATE" });
  });

  it("rejects zero, overpay, and already-paid claims while restoring the marker", async () => {
    const sales = new FakeSalesRepository();
    const inventory = new FakeWholesaleInventoryWriter();
    const orderId = seedOrder(sales, "RESERVED", 1000);
    const { record, transactions } = salesService("OWNER", sales, inventory);
    await expect(record.execute({ orderId, idempotencyKey: "already-paid", method: "CASH", amount: php(1) })).rejects.toMatchObject({ code: "INVALID_PAYMENT_AMOUNT" });
    expect(sales.payments).toHaveLength(1);
    expect(transactions.transaction.salesMarker).toBe("");

    const secondSales = new FakeSalesRepository();
    const secondOrderId = seedOrder(secondSales);
    const second = salesService("OWNER", secondSales, new FakeWholesaleInventoryWriter()).record;
    await expect(second.execute({ orderId: secondOrderId, idempotencyKey: "zero", method: "CASH", amount: php(0) })).rejects.toMatchObject({ code: "INVALID_PAYMENT_AMOUNT" });
    await expect(second.execute({ orderId: secondOrderId, idempotencyKey: "overpay", method: "CASH", amount: php(1001) })).rejects.toMatchObject({ code: "OVERPAYMENT_NOT_SUPPORTED" });
    expect(secondSales.payments).toHaveLength(0);
  });

  it("replays an identical idempotency key without appending another Payment", async () => {
    const sales = new FakeSalesRepository();
    const orderId = seedOrder(sales);
    const { record } = salesService("MANAGER", sales, new FakeWholesaleInventoryWriter());
    const command = { orderId, idempotencyKey: "payment-replay", method: "GCASH" as const, amount: php(400), externalReference: "same" };
    const first = await record.execute(command);
    const replay = await record.execute(command);
    expect(replay).toEqual(first);
    expect(sales.payments).toHaveLength(1);
    await expect(record.execute({ ...command, amount: php(401) })).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  });
});
