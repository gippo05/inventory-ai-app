import { Capability, hasCapability } from "../../../organization";
import type { ExecutionContext } from "../../../../shared/primitives/execution-context";
import type { TransactionContext } from "../../../../shared/primitives/transaction";
import { isPostgresError } from "../../../../shared/infrastructure/database/postgres-error";
import { InventoryPosition } from "../../domain/inventory-position";
import type { InventoryPositionId, StockMovementId } from "../../domain/identifiers";
import type { ProductId } from "../../../catalog";
import { InventoryRepositoryError, type InventoryRepositoryFactory, type InventoryRepository } from "./receive-stock";

export const RESTOCK_RETURNED_OPERATION_MARKER = "inventory.restock-returned" as const;
const INSPECTION_OPERATION_NAMESPACE = "sales.inspect-return" as const;
const SETTING = "request.inventory_internal_operation";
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
  constructor(readonly code: InventoryReturnWriterErrorCode, readonly transactionAborted = false) {
    super(`Inventory Return writer failed: ${code}`);
    this.name = "InventoryReturnWriterError";
  }
}
export interface InventoryReturnWriter {
  restockReturned(command: RestockReturnedCommand): Promise<readonly RestockedProduct[]>;
}
export interface InventoryReturnWriterFactory {
  forTransaction(context: TransactionContext): InventoryReturnWriter;
}

/** Sales owns the transaction, inspection state, and single idempotency claim. */
export class TransactionBoundInventoryReturnWriterFactory implements InventoryReturnWriterFactory {
  constructor(private readonly repositories: InventoryRepositoryFactory) {}
  forTransaction(transaction: TransactionContext): InventoryReturnWriter {
    return new TransactionBoundInventoryReturnWriter(transaction, this.repositories.forTransaction(transaction));
  }
}

class TransactionBoundInventoryReturnWriter implements InventoryReturnWriter {
  constructor(private readonly transaction: TransactionContext, private readonly inventory: InventoryRepository) {}

  async restockReturned(command: RestockReturnedCommand): Promise<readonly RestockedProduct[]> {
    const context = command.executionContext;
    if (!hasCapability(context.role, Capability.MANAGE_RETURNS)) throw new InventoryReturnWriterError("NOT_AUTHORIZED");
    const identifiers = [command.returnId, command.returnItemId, command.orderId, command.orderItemId,
      command.operationNamespace, command.idempotencyKey];
    if (command.operationNamespace !== INSPECTION_OPERATION_NAMESPACE
      || identifiers.some((id) => typeof id !== "string" || !id.trim()) || !command.demands.length) {
      throw new InventoryReturnWriterError("VALIDATION_FAILED");
    }
    const seen = new Set<ProductId>();
    for (const demand of command.demands) {
      if (!demand.productId || seen.has(demand.productId) || typeof demand.quantity !== "bigint"
        || demand.quantity <= BigInt(0) || demand.quantity > MAX) throw new InventoryReturnWriterError("VALIDATION_FAILED");
      seen.add(demand.productId);
    }
    const demands = [...command.demands].sort((a, b) => a.productId.localeCompare(b.productId));
    let previous = "";
    let markerSet = false;
    let aborted = false;
    try {
      const rows = await this.transaction.query("select current_setting($1, true) as value", [SETTING]);
      previous = typeof rows[0]?.value === "string" ? rows[0].value : "";
      await this.transaction.query("select set_config($1, $2, true)", [SETTING, RESTOCK_RETURNED_OPERATION_MARKER]);
      markerSet = true;
      const pending = [];
      for (const demand of demands) {
        const locked = await this.inventory.lockOrCreatePosition({
          businessId: context.businessId, locationId: context.locationId, productId: demand.productId,
          onHandQuantity: BigInt(0), reservedQuantity: BigInt(0),
        });
        const current = InventoryPosition.rehydrate(locked.state);
        if (!current.ok) throw new InventoryReturnWriterError("INVALID_STATE");
        const next = current.value.receivePhysical(demand.quantity);
        if (!next.ok) throw new InventoryReturnWriterError("VALIDATION_FAILED");
        pending.push({ demand, locked, before: current.value.snapshot, after: next.value.snapshot });
      }
      const result: RestockedProduct[] = [];
      for (const item of pending) {
        await this.inventory.savePosition({ id: item.locked.id, state: item.after });
        const stockMovementId = await this.inventory.appendStockMovement({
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
    } catch (error) {
      if (error instanceof InventoryReturnWriterError) throw error;
      if (error instanceof InventoryRepositoryError) {
        aborted = error.transactionAborted;
        if (error.code === "NOT_AUTHORIZED" || error.code === "INVALID_STATE") throw new InventoryReturnWriterError(error.code, aborted);
      }
      aborted = error instanceof InventoryRepositoryError ? aborted : isPostgresError(error);
      throw new InventoryReturnWriterError("PERSISTENCE_FAILED", aborted);
    } finally {
      // Failed SQL aborts the caller's transaction; its rollback restores LOCAL settings.
      if (markerSet && !aborted) await this.transaction.query("select set_config($1, $2, true)", [SETTING, previous]);
    }
  }
}
