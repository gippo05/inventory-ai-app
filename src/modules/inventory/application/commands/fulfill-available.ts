import { Capability, hasCapability } from "../../../organization";
import type { ExecutionContext } from "../../../../shared/primitives/execution-context";
import { TransactionScopeError, type TransactionContext } from "../../../../shared/primitives/transaction";
import { isPostgresError } from "../../../../shared/infrastructure/database/postgres-error";
import {
  InventoryPosition,
  type InventoryPositionSnapshot,
  type InventoryPositionState,
} from "../../domain/inventory-position";
import type { InventoryPositionId, StockMovementId } from "../../domain/identifiers";
import {
  InventoryRepositoryError,
  type InventoryPositionRecord,
  type InventoryRepository,
  type InventoryRepositoryErrorCode,
  type InventoryRepositoryFactory,
} from "./receive-stock";
import type { ProductId } from "../../../catalog";

export const FULFILL_AVAILABLE_OPERATION_MARKER = "inventory.fulfill-available" as const;

const MAX_PERSISTED_QUANTITY = BigInt("9223372036854775807");

export interface ProductDemand {
  readonly productId: ProductId;
  readonly quantity: bigint;
}

export interface FulfillAvailableCommand {
  /** Trusted server-side context resolved before the authoritative transaction opened. */
  readonly executionContext: ExecutionContext;
  readonly demands: readonly ProductDemand[];
  /** Opaque metadata owned by the future top-level Sales operation. */
  readonly operationNamespace: string;
  readonly idempotencyKey: string;
}

export interface FulfilledProduct {
  readonly productId: ProductId;
  readonly quantity: bigint;
  readonly inventoryPositionId: InventoryPositionId;
  readonly stockMovementId: StockMovementId;
  readonly onHandQuantity: bigint;
  readonly reservedQuantity: bigint;
  readonly availableQuantity: bigint;
}

export type InventoryCommerceWriterErrorCode =
  | "NOT_AUTHORIZED"
  | "VALIDATION_FAILED"
  | "INSUFFICIENT_AVAILABLE"
  | "INVALID_STATE"
  | "PERSISTENCE_FAILED";

export class InventoryCommerceWriterError extends Error {
  constructor(
    readonly code: InventoryCommerceWriterErrorCode,
    readonly transactionAborted = false,
    options?: { readonly cause?: unknown },
  ) {
    super(`Inventory Commerce writer failed: ${code}`, options);
    this.name = "InventoryCommerceWriterError";
  }
}

export interface InventoryCommerceWriter {
  fulfillAvailable(command: FulfillAvailableCommand): Promise<readonly FulfilledProduct[]>;
}

export interface InventoryCommerceWriterFactory {
  forTransaction(context: TransactionContext): InventoryCommerceWriter;
}

const REPOSITORY_ERROR_CODE_MAP = {
  NOT_AUTHORIZED: "NOT_AUTHORIZED",
  INVALID_STATE: "INVALID_STATE",
  IDEMPOTENCY_CONFLICT: "PERSISTENCE_FAILED",
  PERSISTENCE_FAILED: "PERSISTENCE_FAILED",
} as const satisfies Record<InventoryRepositoryErrorCode, InventoryCommerceWriterErrorCode>;

interface PendingFulfillment {
  readonly demand: ProductDemand;
  readonly locked: { readonly id: InventoryPositionId; readonly state: InventoryPositionState };
  readonly before: InventoryPositionSnapshot;
  readonly after: InventoryPositionSnapshot;
}

/**
 * Application composition for a caller-owned transaction. This factory and
 * writer never open, nest, commit, or claim idempotency for a transaction.
 */
export class TransactionBoundInventoryCommerceWriterFactory implements InventoryCommerceWriterFactory {
  constructor(private readonly repositories: InventoryRepositoryFactory) {}

  forTransaction(context: TransactionContext): InventoryCommerceWriter {
    return new TransactionBoundInventoryCommerceWriter(context, this.repositories);
  }
}

class TransactionBoundInventoryCommerceWriter implements InventoryCommerceWriter {
  constructor(
    private readonly transaction: TransactionContext,
    private readonly repositories: InventoryRepositoryFactory,
  ) {}

  async fulfillAvailable(command: FulfillAvailableCommand): Promise<readonly FulfilledProduct[]> {
    const context = command.executionContext;
    if (!hasCapability(context.role, Capability.PROCESS_SALES)) {
      throw new InventoryCommerceWriterError("NOT_AUTHORIZED");
    }
    const demands = normalizeDemands(command.demands);
    const operationNamespace = command.operationNamespace.trim();
    const idempotencyKey = command.idempotencyKey.trim();
    if (!operationNamespace || !idempotencyKey) {
      throw new InventoryCommerceWriterError("VALIDATION_FAILED");
    }

    try {
      return await this.transaction.withOperationScope(FULFILL_AVAILABLE_OPERATION_MARKER, (scopedTransaction) =>
        executeFulfillInScope(this.repositories.forTransaction(scopedTransaction), context, demands, operationNamespace, idempotencyKey),
      );
    } catch (error) {
      if (error instanceof InventoryCommerceWriterError || error instanceof TransactionScopeError) throw error;
      if (error instanceof InventoryRepositoryError) {
        throw new InventoryCommerceWriterError(REPOSITORY_ERROR_CODE_MAP[error.code], error.transactionAborted, { cause: error });
      }
      throw new InventoryCommerceWriterError("PERSISTENCE_FAILED", isPostgresError(error), { cause: error });
    }
  }
}

async function executeFulfillInScope(
  inventory: InventoryRepository,
  context: ExecutionContext,
  demands: readonly ProductDemand[],
  operationNamespace: string,
  idempotencyKey: string,
): Promise<readonly FulfilledProduct[]> {
  const pending: PendingFulfillment[] = [];
  for (const demand of demands) {
    const locked = await inventory.lockOrCreatePosition({
      businessId: context.businessId,
      locationId: context.locationId,
      productId: demand.productId,
      onHandQuantity: BigInt(0),
      reservedQuantity: BigInt(0),
    });
    pending.push({ locked, demand, ...computeFulfillTransition(locked.state, demand.quantity) });
  }

  const fulfilled: FulfilledProduct[] = [];
  for (const item of pending) {
    await inventory.savePosition(toPositionRecord(item.locked.id, item.after));
    const stockMovementId = await inventory.appendStockMovement({
      businessId: context.businessId,
      locationId: context.locationId,
      productId: item.demand.productId,
      inventoryPositionId: item.locked.id,
      quantityDelta: -item.demand.quantity,
      onHandBefore: item.before.onHandQuantity,
      onHandAfter: item.after.onHandQuantity,
      reservedAfter: item.after.reservedQuantity,
      availableAfter: item.after.availableQuantity,
      movementType: "SALE_FULFILLMENT",
      actorId: context.actorId,
      operationNamespace,
      idempotencyKey: `${idempotencyKey}:product:${item.demand.productId}`,
    });
    fulfilled.push({
      productId: item.demand.productId,
      quantity: item.demand.quantity,
      inventoryPositionId: item.locked.id,
      stockMovementId,
      onHandQuantity: item.after.onHandQuantity,
      reservedQuantity: item.after.reservedQuantity,
      availableQuantity: item.after.availableQuantity,
    });
  }
  return fulfilled;
}

function computeFulfillTransition(state: InventoryPositionState, quantity: bigint) {
  const current = InventoryPosition.rehydrate(state);
  if (!current.ok) throw new InventoryCommerceWriterError("INVALID_STATE");
  const transitioned = current.value.fulfillAvailable(quantity);
  if (!transitioned.ok) {
    const code = transitioned.error.code === "INSUFFICIENT_AVAILABLE" ? "INSUFFICIENT_AVAILABLE" : "VALIDATION_FAILED";
    throw new InventoryCommerceWriterError(code);
  }
  return { before: current.value.snapshot, after: transitioned.value.snapshot };
}

function normalizeDemands(demands: readonly ProductDemand[]): readonly ProductDemand[] {
  if (demands.length === 0) throw new InventoryCommerceWriterError("VALIDATION_FAILED");
  const quantities = new Map<ProductId, bigint>();
  for (const demand of demands) {
    if (demand.quantity <= BigInt(0) || demand.quantity > MAX_PERSISTED_QUANTITY) {
      throw new InventoryCommerceWriterError("VALIDATION_FAILED");
    }
    const previous = quantities.get(demand.productId) ?? BigInt(0);
    const next = previous + demand.quantity;
    if (next > MAX_PERSISTED_QUANTITY) throw new InventoryCommerceWriterError("VALIDATION_FAILED");
    quantities.set(demand.productId, next);
  }
  return [...quantities.entries()]
    .toSorted(([left], [right]) => left.localeCompare(right))
    .map(([productId, quantity]) => ({ productId, quantity }));
}

function toPositionRecord(
  id: InventoryPositionId,
  snapshot: InventoryPositionState & { readonly availableQuantity: bigint },
): InventoryPositionRecord {
  return {
    id,
    state: {
      businessId: snapshot.businessId,
      locationId: snapshot.locationId,
      productId: snapshot.productId,
      onHandQuantity: snapshot.onHandQuantity,
      reservedQuantity: snapshot.reservedQuantity,
    },
  };
}
