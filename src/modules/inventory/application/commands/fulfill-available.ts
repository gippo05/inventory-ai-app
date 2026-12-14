import { Capability, hasCapability } from "../../../organization";
import type { ExecutionContext } from "../../../../shared/primitives/execution-context";
import type { TransactionContext } from "../../../../shared/primitives/transaction";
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
  type InventoryRepositoryFactory,
} from "./receive-stock";
import type { ProductId } from "../../../catalog";

export const FULFILL_AVAILABLE_OPERATION_MARKER = "inventory.fulfill-available" as const;

const MAX_PERSISTED_QUANTITY = BigInt("9223372036854775807");
const INTERNAL_OPERATION_SETTING = "request.inventory_internal_operation";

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
  ) {
    super(`Inventory Commerce writer failed: ${code}`);
    this.name = "InventoryCommerceWriterError";
  }
}

export interface InventoryCommerceWriter {
  fulfillAvailable(command: FulfillAvailableCommand): Promise<readonly FulfilledProduct[]>;
}

export interface InventoryCommerceWriterFactory {
  forTransaction(context: TransactionContext): InventoryCommerceWriter;
}

/**
 * Application composition for a caller-owned transaction. This factory and
 * writer never open, nest, commit, or claim idempotency for a transaction.
 */
export class TransactionBoundInventoryCommerceWriterFactory implements InventoryCommerceWriterFactory {
  constructor(private readonly repositories: InventoryRepositoryFactory) {}

  forTransaction(context: TransactionContext): InventoryCommerceWriter {
    return new TransactionBoundInventoryCommerceWriter(context, this.repositories.forTransaction(context));
  }
}

class TransactionBoundInventoryCommerceWriter implements InventoryCommerceWriter {
  constructor(
    private readonly transaction: TransactionContext,
    private readonly inventory: InventoryRepository,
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

    let previousOperationMarker: string | null = null;
    let operationMarkerSet = false;
    let transactionAborted = false;
    try {
      const previousSetting = await this.transaction.query(
        "select current_setting($1, true) as value",
        [INTERNAL_OPERATION_SETTING],
      );
      const value = previousSetting[0]?.value;
      previousOperationMarker = typeof value === "string" && value.length > 0 ? value : null;
      await this.transaction.query("select set_config($1, $2, true)", [
        INTERNAL_OPERATION_SETTING,
        FULFILL_AVAILABLE_OPERATION_MARKER,
      ]);
      operationMarkerSet = true;

      const pending: Array<{
        readonly demand: ProductDemand;
        readonly locked: { readonly id: InventoryPositionId; readonly state: InventoryPositionState };
        readonly before: InventoryPositionSnapshot;
        readonly after: InventoryPositionSnapshot;
      }> = [];

      // Product IDs are sorted by normalizeDemands before any row is locked.
      for (const demand of demands) {
        const locked = await this.inventory.lockOrCreatePosition({
          businessId: context.businessId,
          locationId: context.locationId,
          productId: demand.productId,
          onHandQuantity: BigInt(0),
          reservedQuantity: BigInt(0),
        });
        const current = InventoryPosition.rehydrate(locked.state);
        if (!current.ok) throw new InventoryCommerceWriterError("INVALID_STATE");
        const before = current.value.snapshot;
        const transitioned = current.value.fulfillAvailable(demand.quantity);
        if (!transitioned.ok) {
          if (transitioned.error.code === "INSUFFICIENT_AVAILABLE") {
            throw new InventoryCommerceWriterError("INSUFFICIENT_AVAILABLE");
          }
          throw new InventoryCommerceWriterError("VALIDATION_FAILED");
        }
        pending.push({ locked, demand, before, after: transitioned.value.snapshot });
      }

      const fulfilled: FulfilledProduct[] = [];
      for (const item of pending) {
        await this.inventory.savePosition(toPositionRecord(item.locked.id, item.after));
        const stockMovementId = await this.inventory.appendStockMovement({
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
          // StockMovement requires one unique operation key per row. The
          // future Sales claim remains the single business idempotency owner.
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
    } catch (error) {
      if (error instanceof InventoryCommerceWriterError) throw error;
      if (error instanceof InventoryRepositoryError) {
        transactionAborted = error.transactionAborted;
        if (error.code === "NOT_AUTHORIZED") throw new InventoryCommerceWriterError("NOT_AUTHORIZED", transactionAborted);
        if (error.code === "INVALID_STATE") throw new InventoryCommerceWriterError("INVALID_STATE", transactionAborted);
        throw new InventoryCommerceWriterError("PERSISTENCE_FAILED", transactionAborted);
      }
      transactionAborted = isPostgresError(error);
      throw new InventoryCommerceWriterError("PERSISTENCE_FAILED", transactionAborted);
    } finally {
      if (operationMarkerSet && !transactionAborted) {
        await this.transaction.query("select set_config($1, $2, true)", [
          INTERNAL_OPERATION_SETTING,
          previousOperationMarker ?? "",
        ]);
      }
    }
  }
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
    .sort(([left], [right]) => left.localeCompare(right))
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
