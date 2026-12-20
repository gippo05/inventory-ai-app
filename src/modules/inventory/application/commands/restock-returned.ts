import { Capability, hasCapability } from "../../../organization";
import { isPostgresError } from "../../../../shared/infrastructure/database/postgres-error";
import type { ExecutionContext } from "../../../../shared/primitives/execution-context";
import { TransactionScopeError, type TransactionContext } from "../../../../shared/primitives/transaction";
import { InventoryPosition } from "../../domain/inventory-position";
import type { InventoryPositionId, StockMovementId } from "../../domain/identifiers";
import type { ProductId } from "../../../catalog";
import {
  InventoryRepositoryError,
  type InventoryRepositoryErrorCode,
  type InventoryRepositoryFactory,
} from "./receive-stock";

export const RESTOCK_RETURNED_OPERATION_MARKER = "inventory.restock-returned" as const;
const INSPECTION_OPERATION_NAMESPACE = "sales.inspect-return" as const;
const MAX = BigInt("9223372036854775807");

export interface RestockReturnedCommand {
  readonly executionContext: ExecutionContext;
  readonly returnId: string;
  readonly returnItemId: string;
  readonly orderId: string;
  readonly orderItemId: string;
  /** Exact Products accepted by the authoritative Sales inspection, using historical composition. */
  readonly demands: readonly { readonly productId: ProductId; readonly quantity: bigint }[];
  readonly historicalBundleSource: "ORDER_ITEM_SNAPSHOT" | "LEGACY_SALE_MOVEMENTS" | null;
  readonly operationNamespace: string;
  readonly idempotencyKey: string;
}

export interface RestockedProduct {
  readonly productId: ProductId;
  readonly quantity: bigint;
  readonly inventoryPositionId: InventoryPositionId;
  readonly stockMovementId: StockMovementId;
}

export type InventoryReturnWriterErrorCode = "NOT_AUTHORIZED" | "VALIDATION_FAILED" | "INVALID_STATE" | "PERSISTENCE_FAILED";
export class InventoryReturnWriterError extends Error {
  constructor(
    readonly code: InventoryReturnWriterErrorCode,
    readonly transactionAborted = false,
    options?: { readonly cause?: unknown },
  ) {
    super(`Inventory Return writer failed: ${code}`, options);
    this.name = "InventoryReturnWriterError";
  }
}
export interface InventoryReturnWriter {
  restockReturned(command: RestockReturnedCommand): Promise<readonly RestockedProduct[]>;
}
export interface InventoryReturnWriterFactory {
  forTransaction(context: TransactionContext): InventoryReturnWriter;
}

const REPOSITORY_ERROR_CODE_MAP = {
  NOT_AUTHORIZED: "NOT_AUTHORIZED",
  INVALID_STATE: "INVALID_STATE",
  IDEMPOTENCY_CONFLICT: "PERSISTENCE_FAILED",
  PERSISTENCE_FAILED: "PERSISTENCE_FAILED",
} as const satisfies Record<InventoryRepositoryErrorCode, InventoryReturnWriterErrorCode>;

/** Sales owns the transaction, inspection state, and single idempotency claim. */
export class TransactionBoundInventoryReturnWriterFactory implements InventoryReturnWriterFactory {
  constructor(private readonly repositories: InventoryRepositoryFactory) {}
  forTransaction(transaction: TransactionContext): InventoryReturnWriter {
    return new TransactionBoundInventoryReturnWriter(transaction, this.repositories);
  }
}

class TransactionBoundInventoryReturnWriter implements InventoryReturnWriter {
  constructor(
    private readonly transaction: TransactionContext,
    private readonly repositories: InventoryRepositoryFactory,
  ) {}

  async restockReturned(command: RestockReturnedCommand): Promise<readonly RestockedProduct[]> {
    const context = command.executionContext;
    if (!hasCapability(context.role, Capability.MANAGE_RETURNS)) {
      throw new InventoryReturnWriterError("NOT_AUTHORIZED");
    }
    const demands = validatedDemands(command);
    try {
      return await this.transaction.withOperationScope(RESTOCK_RETURNED_OPERATION_MARKER, async (scopedTransaction) => {
        const inventory = this.repositories.forTransaction(scopedTransaction);
        const pending = [];
        for (const demand of demands) {
          const locked = await inventory.lockOrCreatePosition({
            businessId: context.businessId, locationId: context.locationId, productId: demand.productId,
            onHandQuantity: BigInt(0), reservedQuantity: BigInt(0),
          });
          const transition = computeRestockTransition(locked.state, demand.quantity);
          pending.push({ demand, locked, ...transition });
        }
        const result: RestockedProduct[] = [];
        for (const item of pending) {
          await inventory.savePosition({ id: item.locked.id, state: item.after });
          const stockMovementId = await inventory.appendStockMovement({
            businessId: context.businessId, locationId: context.locationId, productId: item.demand.productId,
            inventoryPositionId: item.locked.id, quantityDelta: item.demand.quantity,
            onHandBefore: item.before.onHandQuantity, onHandAfter: item.after.onHandQuantity,
            reservedAfter: item.after.reservedQuantity, availableAfter: item.after.availableQuantity,
            movementType: "RETURN_RESTOCK", actorId: context.actorId,
            operationNamespace: command.operationNamespace,
            idempotencyKey: `${command.idempotencyKey}:return-item:${command.returnItemId}:product:${item.demand.productId}`,
            sourceReturnId: command.returnId, sourceReturnItemId: command.returnItemId,
            sourceOrderId: command.orderId, sourceOrderItemId: command.orderItemId,
            historicalBundleSource: command.historicalBundleSource,
          });
          result.push({ productId: item.demand.productId, quantity: item.demand.quantity,
            inventoryPositionId: item.locked.id, stockMovementId });
        }
        return result;
      });
    } catch (error) {
      if (error instanceof InventoryReturnWriterError || error instanceof TransactionScopeError) throw error;
      if (error instanceof InventoryRepositoryError) {
        throw new InventoryReturnWriterError(REPOSITORY_ERROR_CODE_MAP[error.code], error.transactionAborted, { cause: error });
      }
      throw new InventoryReturnWriterError("PERSISTENCE_FAILED", isPostgresError(error), { cause: error });
    }
  }
}

function computeRestockTransition(state: Parameters<typeof InventoryPosition.rehydrate>[0], quantity: bigint) {
  const position = InventoryPosition.rehydrate(state);
  if (!position.ok) throw new InventoryReturnWriterError("INVALID_STATE");
  const updated = position.value.receivePhysical(quantity);
  if (!updated.ok) throw new InventoryReturnWriterError("VALIDATION_FAILED");
  return { before: position.value.snapshot, after: updated.value.snapshot };
}

function isNonEmptyString(value: string): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

function isValidDemand(demand: RestockReturnedCommand["demands"][number]): boolean {
  return Boolean(demand.productId)
    && typeof demand.quantity === "bigint"
    && demand.quantity > BigInt(0)
    && demand.quantity <= MAX;
}

function validatedDemands(command: RestockReturnedCommand): RestockReturnedCommand["demands"] {
  const identifiers = [command.returnId, command.returnItemId, command.orderId, command.orderItemId,
    command.operationNamespace, command.idempotencyKey];
  const uniqueProducts = new Set(command.demands.map((demand) => demand.productId));
  const valid = command.operationNamespace === INSPECTION_OPERATION_NAMESPACE
    && identifiers.every((identifier) => isNonEmptyString(identifier))
    && command.demands.length > 0
    && uniqueProducts.size === command.demands.length
    && command.demands.every((demand) => isValidDemand(demand));
  if (!valid) throw new InventoryReturnWriterError("VALIDATION_FAILED");
  return command.demands.toSorted((a, b) => a.productId.localeCompare(b.productId));
}
