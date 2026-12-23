import { describe, expect, it } from "vitest";

import {
  CompletePhysicalSale,
  CompletePhysicalSaleError,
  calculateOrderItemSnapshot,
  type CompletePhysicalSaleCommand,
  type SalesIdempotencyClaim,
  type SalesRepository,
  type SalesRepositoryFactory,
  type SalesOrderItemInsert,
  type SalesOrderInsert,
  type SalesPaymentInsert,
  type SalesOutboxInsert,
  type Order,
  type PaymentRecord,
  SalesRepositoryError,
} from "../../src/modules/sales";
import type { CatalogCommerceReader, CatalogCommerceReaderFactory, CatalogCommerceProductTarget } from "../../src/modules/catalog";
import type { InventoryCommerceWriter, InventoryCommerceWriterFactory } from "../../src/modules/inventory";
import type { ExecutionContext } from "../../src/shared/primitives/execution-context";
import { asActorId, asBusinessId, asLocationId, asMembershipId } from "../../src/shared/primitives/identifiers";
import { Money } from "../../src/shared/primitives/money";
import type { TransactionContext, TransactionManager, TransactionOperation } from "../../src/shared/primitives/transaction";
import { asProductId, asBundleId } from "../../src/modules/catalog";

const actorId = asActorId("11111111-1111-1111-1111-111111111111");
const businessId = asBusinessId("22222222-2222-2222-2222-222222222222");
const locationId = asLocationId("33333333-3333-3333-3333-333333333333");
const membershipId = asMembershipId("44444444-4444-4444-4444-444444444444");
const productId = asProductId("55555555-5555-5555-5555-555555555555");

const php = (minor: number | string) => Money.fromMinorUnits(BigInt(minor), "PHP");

class FakeTransactionManager implements TransactionManager {
  readonly transaction: FakeTransaction = new FakeTransaction();

  async withinTransaction<T>(work: (context: TransactionContext) => Promise<T>): Promise<T> {
    return await work(this.transaction);
  }

  async withinActorTransaction<T>(_actorId: typeof actorId, work: (context: TransactionContext) => Promise<T>): Promise<T> {
    return await work(this.transaction);
  }
}

class FakeTransaction implements TransactionContext {
  readonly kind = "transaction" as const;
  readonly driver = {};
  marker = "";

  query(statement: string, parameters: readonly unknown[] = []): Promise<readonly Record<string, unknown>[]> {
    if (statement.includes("current_setting")) return Promise.resolve([{ value: this.marker }]);
    if (statement.includes("set_config")) {
      this.marker = String(parameters[1] ?? "");
    }
    return Promise.resolve([]);
  }

  withOperationScope<T>(_operation: TransactionOperation, work: (scopedContext: TransactionContext) => Promise<T>): Promise<T> {
    return work(this);
  }
}

const assertCompletedRecordId = (recordId: string): void => expect(recordId).toBe("66666666-6666-6666-6666-666666666666");
class FakeSalesRepository implements SalesRepository {
  private committed: { fingerprint: string; outcome: unknown } | null = null;
  orders: SalesOrderInsert[] = [];
  items: SalesOrderItemInsert[] = [];
  payments: SalesPaymentInsert[] = [];
  outbox: SalesOutboxInsert[] = [];

  claimIdempotency(input: { requestFingerprint: string }): Promise<SalesIdempotencyClaim> {
    this.pendingFingerprint = input.requestFingerprint;
    if (!this.committed) return Promise.resolve({ kind: "CLAIMED", recordId: "66666666-6666-6666-6666-666666666666" });
    if (this.committed.fingerprint !== input.requestFingerprint) return Promise.reject(new SalesRepositoryError("IDEMPOTENCY_CONFLICT"));
    return Promise.resolve({
      kind: "COMMITTED",
      record: {
        id: "66666666-6666-6666-6666-666666666666",
        requestFingerprint: this.committed.fingerprint,
        outcome: this.committed.outcome,
      },
    });
  }

  completeIdempotency(recordId: string, outcome: unknown): Promise<void> {
    assertCompletedRecordId(recordId); this.committed = { fingerprint: this.pendingFingerprint!, outcome };
    return Promise.resolve();
  }

  createOrder(input: SalesOrderInsert): Promise<void> {
    this.orders.push(input);
    return Promise.resolve();
  }

  createOrderItems(input: readonly SalesOrderItemInsert[]): Promise<void> {
    this.items.push(...input);
    return Promise.resolve();
  }

  createPayments(input: readonly SalesPaymentInsert[]): Promise<void> {
    this.payments.push(...input);
    return Promise.resolve();
  }

  lockOrderForWholesale(): Promise<Order | null> {
    return Promise.resolve(null);
  }

  listOrderPayments(): Promise<readonly PaymentRecord[]> {
    return Promise.resolve([]);
  }

  markWholesaleFulfilled(): Promise<void> {
    return Promise.reject(new SalesRepositoryError("INVALID_STATE"));
  }

  markWholesaleCancelled(): Promise<void> {
    return Promise.reject(new SalesRepositoryError("INVALID_STATE"));
  }

  appendOutboxEvent(input: SalesOutboxInsert): Promise<void> {
    this.outbox.push(input);
    return Promise.resolve();
  }

  pendingFingerprint: string | null = null;
}

class FakeInventoryWriter implements InventoryCommerceWriter {
  demands: readonly { readonly productId: string; readonly quantity: bigint }[] = [];

  fulfillAvailable(fulfillmentCommand: { readonly demands: readonly { readonly productId: string; readonly quantity: bigint }[] }) {
    this.demands = fulfillmentCommand.demands;
    return Promise.resolve([]);
  }
}

function product(): CatalogCommerceProductTarget {
  return {
    targetType: "PRODUCT",
    productId,
    businessId,
    name: "Product One",
    sku: "SKU-1",
    currentRetailPrice: php(1000),
    currentTechnicianPrice: php(800),
    currentCost: php(600),
  };
}

function context(role: "OWNER" | "MANAGER" | "CASHIER"): ExecutionContext {
  return { actorId, businessId, locationId, membershipId, role };
}

function command(overrides: Partial<CompletePhysicalSaleCommand> = {}): CompletePhysicalSaleCommand {
  return {
    idempotencyKey: "sale-1",
    lines: [{
      targetType: "PRODUCT",
      targetId: productId,
      quantity: BigInt(2),
      selectedPriceTier: "RETAIL",
      expectedBaseUnitPrice: php(1000),
      manualDiscountPerUnit: php(0),
    }],
    payments: [{ method: "CASH", amount: php(2000), externalReference: null }],
    ...overrides,
  };
}

function service(role: "OWNER" | "MANAGER" | "CASHIER", sales: FakeSalesRepository, inventory: FakeInventoryWriter) {
  const reader: CatalogCommerceReader = {
    resolveProduct: () => Promise.resolve(product()),
    resolveBundle: () => Promise.resolve(null),
    resolvePrice: () => Promise.resolve(null),
  };
  const catalogReaders: CatalogCommerceReaderFactory = { forTransaction: () => reader };
  const inventoryWriters: InventoryCommerceWriterFactory = { forTransaction: () => inventory };
  const salesRepositories: SalesRepositoryFactory = { forTransaction: () => sales };
  const transactions = new FakeTransactionManager();
  const execution = new CompletePhysicalSale(
    { getExecutionContext: () => Promise.resolve(context(role)) },
    transactions,
    salesRepositories,
    catalogReaders,
    inventoryWriters,
  );
  return { execution, transactions };
}

describe("CompletePhysicalSale", () => {
  it("captures immutable historical Bundle composition used by the original fulfillment", async () => {
    const sales = new FakeSalesRepository();
    const inventory = new FakeInventoryWriter();
    const bundleId = asBundleId("99999999-9999-9999-9999-999999999999");
    const components = [{ productId, requiredQuantity: BigInt(3) }];
    const execution = new CompletePhysicalSale(
      { getExecutionContext: () => Promise.resolve(context("CASHIER")) }, new FakeTransactionManager(),
      { forTransaction: () => sales },
      { forTransaction: () => ({
        resolveProduct: () => Promise.resolve(product()), resolvePrice: () => Promise.resolve(null),
        resolveBundle: () => Promise.resolve({ targetType: "BUNDLE", bundleId, businessId, name: "Historical kit", sku: "KIT",
          currentRetailPrice: php(1000), currentTechnicianPrice: php(800), currentCost: null, components }),
      }) },
      { forTransaction: () => inventory },
    );
    await execution.execute(command({ lines: [{ ...command().lines[0]!, targetType: "BUNDLE", targetId: bundleId }] }));
    components[0]!.requiredQuantity = BigInt(99);
    expect(sales.items[0]?.bundleComponentsSnapshot).toEqual([{ productId, requiredQuantity: BigInt(3) }]);
    expect(inventory.demands).toEqual([{ productId, quantity: BigInt(6) }]);
  });

  it("rejects malformed prospective Bundle snapshots and requires a snapshot for Bundle OrderItems", () => {
    const base = {
      targetType: "BUNDLE" as const,
      targetId: "99999999-9999-9999-9999-999999999999",
      nameSnapshot: "Bundle",
      skuSnapshot: "BUNDLE",
      quantity: BigInt(1),
      selectedPriceTier: "RETAIL" as const,
      baseUnitPrice: php(1000),
      manualDiscountPerUnit: php(0),
      unitCostSnapshot: null,
    };
    expect(() => calculateOrderItemSnapshot({ ...base, bundleComponentsSnapshot: null }))
      .toThrowError(/INVALID_ORDER_STATE/u);
    expect(() => calculateOrderItemSnapshot({ ...base, bundleComponentsSnapshot: [
      { productId, requiredQuantity: BigInt(1) },
      { productId, requiredQuantity: BigInt(2) },
    ] })).toThrowError(/INVALID_ORDER_STATE/u);
    expect(() => calculateOrderItemSnapshot({ ...base, bundleComponentsSnapshot: [
      { productId, requiredQuantity: BigInt(0) },
    ] })).toThrowError(/INVALID_ORDER_STATE/u);
  });
  it("creates a safe paid Product sale and aggregates Product demand", async () => {
    const sales = new FakeSalesRepository();
    const inventory = new FakeInventoryWriter();
    const { execution } = service("CASHIER", sales, inventory);

    const result = await execution.execute(command());

    expect(result.paymentStatus).toBe("PAID");
    expect(result.totalAmount).toEqual(php(2000));
    expect(result.outstandingAmount).toEqual(php(0));
    expect(result.items[0]?.lineTotal).toEqual(php(2000));
    expect(result.items[0]).not.toHaveProperty("unitCostSnapshot");
    expect(sales.orders).toHaveLength(1);
    expect(sales.items).toHaveLength(1);
    expect(sales.payments).toHaveLength(1);
    expect(sales.outbox).toHaveLength(1);
    expect(inventory.demands).toEqual([{ productId, quantity: BigInt(2) }]);
  });

  it("allows Manager fixed discounts and denies Cashier discounts before persistence", async () => {
    const managerSales = new FakeSalesRepository();
    const managerInventory = new FakeInventoryWriter();
    const { execution: manager } = service("MANAGER", managerSales, managerInventory);
    await expect(manager.execute(command({
      payments: [{ method: "CASH", amount: php(1800), externalReference: null }],
      lines: [{ ...command().lines[0]!, manualDiscountPerUnit: php(100) }],
    }))).resolves.toMatchObject({ totalAmount: php(1800) });

    const cashierSales = new FakeSalesRepository();
    const cashierInventory = new FakeInventoryWriter();
    const { execution: cashier } = service("CASHIER", cashierSales, cashierInventory);
    await expect(cashier.execute(command({
      payments: [{ method: "CASH", amount: php(1800), externalReference: null }],
      lines: [{ ...command().lines[0]!, manualDiscountPerUnit: php(100) }],
    }))).rejects.toMatchObject({ code: "MANUAL_DISCOUNT_NOT_AUTHORIZED" });
    expect(cashierSales.orders).toHaveLength(0);
    expect(cashierInventory.demands).toHaveLength(0);
  });

  it("rejects stale prices and payment mismatch without authoritative effects", async () => {
    const sales = new FakeSalesRepository();
    const inventory = new FakeInventoryWriter();
    const { execution, transactions } = service("CASHIER", sales, inventory);
    await expect(execution.execute(command({
      lines: [{ ...command().lines[0]!, expectedBaseUnitPrice: php(900) }],
    }))).rejects.toMatchObject({ code: "PRICE_CHANGED" });
    expect(transactions.transaction.marker).toBe("");
    await expect(execution.execute(command({
      idempotencyKey: "sale-2",
      payments: [{ method: "GCASH", amount: php(1000), externalReference: null }],
    }))).rejects.toMatchObject({ code: "INSUFFICIENT_PAYMENT" });
    expect(sales.orders).toHaveLength(0);
    expect(sales.items).toHaveLength(0);
    expect(sales.payments).toHaveLength(0);
    expect(inventory.demands).toHaveLength(0);
  });

  it("requires an expected base price before any authoritative effect", async () => {
    for (const [label, expectedBaseUnitPrice] of [["missing", undefined], ["null", null]] as const) {
      const sales = new FakeSalesRepository();
      const inventory = new FakeInventoryWriter();
      const { execution } = service("CASHIER", sales, inventory);
      const malformedLine = Object.assign({ ...command().lines[0]! }, { expectedBaseUnitPrice });

      await expect(execution.execute(command({
        idempotencyKey: `missing-price-${label}`,
        lines: [malformedLine],
      }))).rejects.toMatchObject({ code: "INVALID_STATE" });
      expect(sales.orders).toHaveLength(0);
      expect(sales.items).toHaveLength(0);
      expect(sales.payments).toHaveLength(0);
      expect(sales.outbox).toHaveLength(0);
      expect(inventory.demands).toHaveLength(0);
    }
  });

  it("rejects an expected base price in the wrong currency before persistence", async () => {
    const sales = new FakeSalesRepository();
    const inventory = new FakeInventoryWriter();
    const { execution } = service("CASHIER", sales, inventory);

    await expect(execution.execute(command({
      lines: [{ ...command().lines[0]!, expectedBaseUnitPrice: Money.fromMinorUnits(BigInt(1000), "USD") }],
    }))).rejects.toMatchObject({ code: "INVALID_CURRENCY" });
    expect(sales.orders).toHaveLength(0);
    expect(inventory.demands).toHaveLength(0);
  });

  it("returns the committed result on replay and rejects semantic key reuse", async () => {
    const sales = new FakeSalesRepository();
    const inventory = new FakeInventoryWriter();
    const { execution } = service("OWNER", sales, inventory);
    const first = await execution.execute(command());
    const replay = await execution.execute(command());
    expect(replay).toEqual(first);
    expect(sales.orders).toHaveLength(1);
    expect(sales.payments).toHaveLength(1);
    await expect(execution.execute(command({ lines: [{ ...command().lines[0]!, quantity: BigInt(3) }] })))
      .rejects.toThrow(CompletePhysicalSaleError);
    await expect(execution.execute(command({ lines: [{ ...command().lines[0]!, quantity: BigInt(3) }] })))
      .rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  });
});
