import { describe, expect, it } from "vitest";

import {
  asInventoryPositionId,
  asStockMovementId,
  InventoryRepositoryError,
  ReceiveStock,
  ReceiveStockError,
  type AppendOutboxEventInput,
  type IdempotencyClaim,
  type InventoryPositionRecord,
  type InventoryRepository,
  type ReceiveStockCommand,
  type ReceiveStockOutcome,
} from "../../src/modules/inventory";
import { asProductId } from "../../src/modules/catalog";
import { asActorId, asBusinessId, asLocationId, asMembershipId } from "../../src/shared/primitives/identifiers";
import type { ExecutionContext } from "../../src/shared/primitives/execution-context";
import type { TransactionContext, TransactionManager } from "../../src/shared/primitives/transaction";
import type { CatalogRepository, ProductView } from "../../src/modules/catalog";

const quantity: (value: number | string) => bigint = BigInt;
const actorId = asActorId("00000000-0000-4000-8000-000000000001");
const businessId = asBusinessId("00000000-0000-4000-8000-000000000002");
const locationId = asLocationId("00000000-0000-4000-8000-000000000003");
const membershipId = asMembershipId("00000000-0000-4000-8000-000000000004");
const productId = asProductId("00000000-0000-4000-8000-000000000005");
const positionId = asInventoryPositionId("00000000-0000-4000-8000-000000000006");
const movementId = asStockMovementId("00000000-0000-4000-8000-000000000007");

const context: ExecutionContext = {
  actorId,
  businessId,
  locationId,
  membershipId,
  role: "MANAGER",
};

const product: ProductView = {
  id: productId,
  businessId,
  sku: "SKU-1",
  name: "Product 1",
  category: "General",
  status: "ACTIVE",
  currentCost: null,
  currentRetailPrice: null,
  currentTechnicianPrice: null,
  archivedAt: null,
  images: [],
};

class FakeInventoryRepository implements InventoryRepository {
  position: InventoryPositionRecord = {
    id: positionId,
    state: {
      businessId,
      productId,
      locationId,
      onHandQuantity: quantity(0),
      reservedQuantity: quantity(0),
    },
  };
  committed: { fingerprint: string; outcome: ReceiveStockOutcome } | null = null;
  saved: InventoryPositionRecord | null = null;
  movementCalls = 0;
  outboxCalls = 0;
  readonly outboxPayloads: unknown[] = [];
  completeCalls = 0;
  failOutbox = false;

  claimIdempotency(input: {
    requestFingerprint: string;
  }): Promise<IdempotencyClaim> {
    if (this.committed) {
      if (this.committed.fingerprint !== input.requestFingerprint) {
        return Promise.reject(new InventoryRepositoryError("IDEMPOTENCY_CONFLICT"));
      }
      return Promise.resolve({
        kind: "COMMITTED",
        record: {
          id: "idempotency-record",
          requestFingerprint: this.committed.fingerprint,
          outcome: this.committed.outcome,
        },
      });
    }
    return Promise.resolve({ kind: "CLAIMED", recordId: "idempotency-record" });
  }

  completeIdempotency(_recordId: string, outcome: ReceiveStockOutcome): Promise<void> {
    this.completeCalls += 1;
    this.committed = { fingerprint: canonicalFingerprint(outcome), outcome };
    return Promise.resolve();
  }

  lockOrCreatePosition(): Promise<InventoryPositionRecord> {
    return Promise.resolve(this.position);
  }

  savePosition(position: InventoryPositionRecord): Promise<void> {
    this.saved = position;
    this.position = position;
    return Promise.resolve();
  }

  appendStockMovement(): Promise<typeof movementId> {
    this.movementCalls += 1;
    return Promise.resolve(movementId);
  }

  appendOutboxEvent(input: AppendOutboxEventInput): Promise<void> {
    if (this.failOutbox) return Promise.reject(new InventoryRepositoryError("PERSISTENCE_FAILED"));
    this.outboxCalls += 1;
    this.outboxPayloads.push(input.payload);
    return Promise.resolve();
  }
}

class FakeTransactions implements TransactionManager {
  calls = 0;
  readonly scopedActors: (typeof actorId)[] = [];
  private createTransaction(): TransactionContext {
    const tx: TransactionContext = { kind: "transaction", driver: {}, query: () => Promise.resolve([]), withOperationScope: (_operation, work) => work(tx) };
    return tx;
  }
  async withinTransaction<T>(work: (context: TransactionContext) => Promise<T>): Promise<T> {
    return await work(this.createTransaction());
  }
  async withinActorTransaction<T>(scopedActor: typeof actorId, work: (context: TransactionContext) => Promise<T>): Promise<T> {
    this.calls += 1;
    this.scopedActors.push(scopedActor);
    return await work(this.createTransaction());
  }
}

const unusedCatalogMethod = (): Promise<never> => Promise.reject(new Error("Unused CatalogRepository method"));

function repositories(inventory: FakeInventoryRepository) {
  const catalog: CatalogRepository = {
    createProduct: unusedCatalogMethod, lockProduct: unusedCatalogMethod, lockProductForCommerce: unusedCatalogMethod,
    updateProduct: unusedCatalogMethod, archiveProduct: unusedCatalogMethod, createBundle: unusedCatalogMethod,
    lockBundle: unusedCatalogMethod, lockBundleForCommerce: unusedCatalogMethod, updateBundle: unusedCatalogMethod,
    archiveBundle: unusedCatalogMethod, replaceBundleComponents: unusedCatalogMethod, listProducts: unusedCatalogMethod,
    listBundles: unusedCatalogMethod, listPriceHistory: unusedCatalogMethod, getBundle: unusedCatalogMethod,
    getProduct: () => Promise.resolve(product),
  };
  return {
    inventory: { forTransaction: () => inventory },
    catalog: { forTransaction: () => catalog },
  };
}

function command(overrides: Partial<ReceiveStockCommand> = {}): ReceiveStockCommand {
  return {
    businessId,
    locationId,
    productId,
    quantity: quantity(10),
    idempotencyKey: "receive-1",
    ...overrides,
  };
}

function canonicalFingerprint(outcome: ReceiveStockOutcome): string {
  return JSON.stringify({
    businessId: outcome.businessId,
    locationId: outcome.locationId,
    productId: outcome.productId,
    quantity: outcome.receivedQuantity,
    operationNamespace: outcome.operationNamespace,
  });
}

function service(
  inventory: FakeInventoryRepository,
  executionContext: ExecutionContext | null = context,
) {
  const transactions = new FakeTransactions();
  const deps = repositories(inventory);
  return {
    service: new ReceiveStock(
      { getExecutionContext: () => Promise.resolve(executionContext) },
      transactions,
      deps.inventory,
      deps.catalog,
    ),
    transactions,
  };
}

describe("ReceiveStock", () => {
  it("authorizes, receives physical stock, and pairs movement/outbox/idempotency effects", async () => {
    const inventory = new FakeInventoryRepository();
    const { service: receiveStock, transactions } = service(inventory);

    const result = await receiveStock.execute(command());

    expect(result).toMatchObject({
      businessId,
      locationId,
      productId,
      inventoryPositionId: positionId,
      stockMovementId: movementId,
      receivedQuantity: quantity(10),
      onHandQuantity: quantity(10),
      reservedQuantity: quantity(0),
      availableQuantity: quantity(10),
    });
    expect(transactions.calls).toBe(1);
    expect(transactions.scopedActors).toEqual([actorId]);
    expect(inventory.outboxPayloads).toEqual([expect.objectContaining({ stockMovementId: movementId })]);
    expect(inventory.saved?.state).toMatchObject({ onHandQuantity: quantity(10), reservedQuantity: quantity(0) });
    expect(inventory.movementCalls).toBe(1);
    expect(inventory.outboxCalls).toBe(1);
    expect(inventory.completeCalls).toBe(1);
  });

  it("returns the original committed outcome for the same key and canonical command", async () => {
    const inventory = new FakeInventoryRepository();
    const { service: receiveStock, transactions } = service(inventory);
    const first = await receiveStock.execute(command());
    const second = await receiveStock.execute(command());

    expect(second).toEqual(first);
    expect(transactions.scopedActors).toEqual([actorId, actorId]);
    expect(inventory.outboxPayloads).toEqual([expect.objectContaining({ stockMovementId: movementId })]);
    expect(inventory.movementCalls).toBe(1);
    expect(inventory.outboxCalls).toBe(1);
    expect(inventory.completeCalls).toBe(1);
  });

  it("rejects reuse of a key for a different canonical command", async () => {
    const inventory = new FakeInventoryRepository();
    const { service: receiveStock, transactions } = service(inventory);
    await receiveStock.execute(command());

    await expect(receiveStock.execute(command({ quantity: quantity(11) }))).rejects.toMatchObject({
      code: "IDEMPOTENCY_CONFLICT",
    });
    expect(transactions.scopedActors).toEqual([actorId, actorId]);
    expect(inventory.outboxPayloads).toEqual([expect.objectContaining({ stockMovementId: movementId })]);
    expect(inventory.movementCalls).toBe(1);
  });

  it("authorizes before consulting idempotency for a Cashier", async () => {
    const inventory = new FakeInventoryRepository();
    const cashierContext = { ...context, role: "CASHIER" as const };
    const { service: receiveStock, transactions } = service(inventory, cashierContext);

    await expect(receiveStock.execute(command())).rejects.toEqual(new ReceiveStockError("NOT_AUTHORIZED"));
    expect(transactions.calls).toBe(0);
    expect(transactions.scopedActors).toEqual([]);
    expect(inventory.outboxPayloads).toEqual([]);
    expect(inventory.movementCalls).toBe(0);
  });

  it("does not report success when the outbox write fails", async () => {
    const inventory = new FakeInventoryRepository();
    inventory.failOutbox = true;
    const { service: receiveStock, transactions } = service(inventory);

    await expect(receiveStock.execute(command())).rejects.toMatchObject({ code: "PERSISTENCE_FAILED" });
    expect(transactions.scopedActors).toEqual([actorId]);
    expect(inventory.outboxPayloads).toEqual([]);
    expect(inventory.completeCalls).toBe(0);
  });

  it("rejects invalid quantity and blank idempotency keys before opening a transaction", async () => {
    const inventory = new FakeInventoryRepository();
    const { service: receiveStock, transactions } = service(inventory);

    await expect(receiveStock.execute(command({ quantity: quantity(0) }))).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    await expect(receiveStock.execute(command({ idempotencyKey: " " }))).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    expect(transactions.calls).toBe(0);
    expect(transactions.scopedActors).toEqual([]);
    expect(inventory.outboxPayloads).toEqual([]);
  });
});
