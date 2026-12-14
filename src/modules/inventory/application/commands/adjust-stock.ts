import { randomUUID } from "node:crypto";

import {
  CatalogRepositoryError,
  type CatalogRepositoryFactory,
  type ProductId,
} from "../../../catalog";
import { Capability, hasCapability } from "../../../organization";
import type { ActorId, BusinessId, LocationId } from "../../../../shared/primitives/identifiers";
import type { ExecutionContext } from "../../../../shared/primitives/execution-context";
import type { TransactionContext, TransactionManager } from "../../../../shared/primitives/transaction";
import { isPostgresError } from "../../../../shared/infrastructure/database/postgres-error";
import {
  InventoryPosition,
  type InventoryPositionState,
} from "../../domain/inventory-position";
import type { InventoryPositionId, OutboxEventId, StockMovementId } from "../../domain/identifiers";
import {
  InventoryRepositoryError,
  type InventoryPositionRecord,
  type InventoryRepository,
  type InventoryRepositoryFactory,
} from "./receive-stock";

export const ADJUST_STOCK_OPERATION_NAMESPACE = "inventory.adjust-stock" as const;
export const ADJUST_STOCK_EVENT_TYPE = "inventory.stock_adjusted.v1" as const;

const MAX_PERSISTED_QUANTITY = BigInt("9223372036854775807");
const MIN_ADJUSTMENT = -MAX_PERSISTED_QUANTITY;

export interface AdjustStockCommand {
  readonly businessId: BusinessId;
  readonly locationId: LocationId;
  readonly productId: ProductId;
  /** Positive values add physical stock; negative values remove it. */
  readonly quantityDelta: bigint;
  readonly idempotencyKey: string;
}

export interface AdjustStockResult {
  readonly businessId: BusinessId;
  readonly locationId: LocationId;
  readonly productId: ProductId;
  readonly inventoryPositionId: InventoryPositionId;
  readonly stockMovementId: StockMovementId;
  readonly operationNamespace: typeof ADJUST_STOCK_OPERATION_NAMESPACE;
  readonly idempotencyKey: string;
  readonly actorId: ActorId;
  readonly quantityDelta: bigint;
  readonly onHandQuantity: bigint;
  readonly reservedQuantity: bigint;
  readonly availableQuantity: bigint;
}

export interface AdjustStockEventPayload {
  readonly eventId: string;
  readonly businessId: string;
  readonly locationId: string;
  readonly productId: string;
  readonly inventoryPositionId: string;
  readonly stockMovementId: string;
  readonly adjustmentQuantity: string;
  readonly resultingOnHand: string;
  readonly resultingReserved: string;
  readonly resultingAvailable: string;
  readonly actorId: string;
  readonly operationNamespace: typeof ADJUST_STOCK_OPERATION_NAMESPACE;
  readonly idempotencyKey: string;
  readonly occurredAt: string;
}

export interface AdjustStockExecutionContextProvider {
  getExecutionContext(): Promise<ExecutionContext | null>;
}

export type AdjustStockErrorCode =
  | "UNAUTHENTICATED"
  | "NOT_AUTHORIZED"
  | "VALIDATION_FAILED"
  | "NOT_FOUND"
  | "INVALID_STATE"
  | "IDEMPOTENCY_CONFLICT"
  | "PERSISTENCE_FAILED";

export class AdjustStockError extends Error {
  constructor(readonly code: AdjustStockErrorCode) {
    super(`AdjustStock failed: ${code}`);
    this.name = "AdjustStockError";
  }
}

interface AdjustStockOutcome {
  readonly kind: "ADJUST_STOCK";
  readonly businessId: string;
  readonly locationId: string;
  readonly productId: string;
  readonly inventoryPositionId: string;
  readonly stockMovementId: string;
  readonly operationNamespace: typeof ADJUST_STOCK_OPERATION_NAMESPACE;
  readonly idempotencyKey: string;
  readonly actorId: string;
  readonly quantityDelta: string;
  readonly onHandQuantity: string;
  readonly reservedQuantity: string;
  readonly availableQuantity: string;
}

export class AdjustStock {
  constructor(
    private readonly contexts: AdjustStockExecutionContextProvider,
    private readonly transactions: TransactionManager,
    private readonly inventoryRepositories: InventoryRepositoryFactory,
    private readonly catalogRepositories: CatalogRepositoryFactory,
  ) {}

  async execute(command: AdjustStockCommand): Promise<AdjustStockResult> {
    const context = await this.contexts.getExecutionContext();
    if (!context) throw new AdjustStockError("UNAUTHENTICATED");
    if (
      context.businessId !== command.businessId
      || context.locationId !== command.locationId
      || !hasCapability(context.role, Capability.ADJUST_INVENTORY)
    ) {
      throw new AdjustStockError("NOT_AUTHORIZED");
    }

    validateCommand(command);
    const requestFingerprint = canonicalFingerprint(command);

    try {
      return await this.transactions.withinActorTransaction(context.actorId, async (transaction) => {
        const previousMarker = await readOperationMarker(transaction);
        let markerSet = false;
        let transactionAborted = false;
        try {
          // Physical quantity changes are paired with a StockMovement by the
          // Sprint 4G database boundary. Keep the marker transaction-local so
          // the command remains the only authority that can enter that path.
          await transaction.query("select set_config($1, $2, true)", [
            "request.inventory_internal_operation",
            ADJUST_STOCK_OPERATION_NAMESPACE,
          ]);
          markerSet = true;
        const inventory = this.inventoryRepositories.forTransaction(transaction);
        const catalog = this.catalogRepositories.forTransaction(transaction);
        const claim = await inventory.claimIdempotency({
          businessId: command.businessId,
          operationNamespace: ADJUST_STOCK_OPERATION_NAMESPACE,
          idempotencyKey: command.idempotencyKey,
          requestFingerprint,
          actorId: context.actorId,
        });

        if (claim.kind === "COMMITTED") return decodeOutcome(claim.record, requestFingerprint);

        const product = await catalog.getProduct(command.businessId, command.productId);
        if (!product || product.status !== "ACTIVE" || product.archivedAt) {
          throw new AdjustStockError("NOT_FOUND");
        }

        const locked = await inventory.lockOrCreatePosition({
          businessId: command.businessId,
          locationId: command.locationId,
          productId: command.productId,
          onHandQuantity: BigInt(0),
          reservedQuantity: BigInt(0),
        });
        const current = InventoryPosition.rehydrate(locked.state);
        if (!current.ok) throw new AdjustStockError("INVALID_STATE");
        const before = current.value.snapshot;
        const transitioned = command.quantityDelta > BigInt(0)
          ? current.value.adjustGain(command.quantityDelta)
          : current.value.adjustLoss(-command.quantityDelta);
        if (!transitioned.ok) throw new AdjustStockError("VALIDATION_FAILED");
        const after = transitioned.value.snapshot;

        const updated: InventoryPositionRecord = {
          id: locked.id,
          state: {
            businessId: after.businessId,
            locationId: after.locationId,
            productId: after.productId,
            onHandQuantity: after.onHandQuantity,
            reservedQuantity: after.reservedQuantity,
          },
        };
        await inventory.savePosition(updated);

        const stockMovementId = await inventory.appendStockMovement({
          businessId: command.businessId,
          locationId: command.locationId,
          productId: command.productId,
          inventoryPositionId: locked.id,
          quantityDelta: command.quantityDelta,
          onHandBefore: before.onHandQuantity,
          onHandAfter: after.onHandQuantity,
          reservedAfter: after.reservedQuantity,
          availableAfter: after.availableQuantity,
          movementType: command.quantityDelta > BigInt(0) ? "ADJUSTMENT_GAIN" : "ADJUSTMENT_LOSS",
          actorId: context.actorId,
          operationNamespace: ADJUST_STOCK_OPERATION_NAMESPACE,
          idempotencyKey: command.idempotencyKey,
        });

        const eventId = randomUUID() as OutboxEventId;
        const occurredAt = new Date().toISOString();
        const outcome: AdjustStockOutcome = {
          kind: "ADJUST_STOCK",
          businessId: command.businessId,
          locationId: command.locationId,
          productId: command.productId,
          inventoryPositionId: locked.id,
          stockMovementId,
          operationNamespace: ADJUST_STOCK_OPERATION_NAMESPACE,
          idempotencyKey: command.idempotencyKey,
          actorId: context.actorId,
          quantityDelta: command.quantityDelta.toString(),
          onHandQuantity: after.onHandQuantity.toString(),
          reservedQuantity: after.reservedQuantity.toString(),
          availableQuantity: after.availableQuantity.toString(),
        };

        await inventory.appendOutboxEvent({
          id: eventId,
          businessId: command.businessId,
          aggregateType: "INVENTORY_POSITION",
          aggregateId: locked.id,
          actorId: context.actorId,
          operationNamespace: ADJUST_STOCK_OPERATION_NAMESPACE,
          idempotencyKey: command.idempotencyKey,
          eventType: ADJUST_STOCK_EVENT_TYPE,
          payload: {
            eventId,
            businessId: command.businessId,
            locationId: command.locationId,
            productId: command.productId,
            inventoryPositionId: locked.id,
            stockMovementId,
            adjustmentQuantity: command.quantityDelta.toString(),
            resultingOnHand: after.onHandQuantity.toString(),
            resultingReserved: after.reservedQuantity.toString(),
            resultingAvailable: after.availableQuantity.toString(),
            actorId: context.actorId,
            operationNamespace: ADJUST_STOCK_OPERATION_NAMESPACE,
            idempotencyKey: command.idempotencyKey,
            occurredAt,
          } satisfies AdjustStockEventPayload,
        });
        await inventory.completeIdempotency(claim.recordId, outcome);
        return mapOutcome(outcome);
        } catch (error) {
          if (error instanceof InventoryRepositoryError) {
            transactionAborted = error.transactionAborted;
          } else if (error instanceof CatalogRepositoryError) {
            transactionAborted = error.transactionAborted;
          } else if (!(error instanceof AdjustStockError) && isPostgresError(error)) {
            // Unknown provider errors may have aborted the transaction; do not
            // issue follow-up SQL against an aborted caller-owned transaction.
            transactionAborted = true;
          }
          throw error;
        } finally {
          if (markerSet && !transactionAborted) {
            await transaction.query("select set_config($1, $2, true)", [
              "request.inventory_internal_operation",
              previousMarker ?? "",
            ]);
          }
        }
      });
    } catch (error) {
      if (error instanceof AdjustStockError) throw error;
      if (error instanceof InventoryRepositoryError) {
        if (error.code === "IDEMPOTENCY_CONFLICT") throw new AdjustStockError("IDEMPOTENCY_CONFLICT");
        if (error.code === "NOT_AUTHORIZED") throw new AdjustStockError("NOT_AUTHORIZED");
        if (error.code === "INVALID_STATE") throw new AdjustStockError("INVALID_STATE");
        throw new AdjustStockError("PERSISTENCE_FAILED");
      }
      if (error instanceof CatalogRepositoryError) {
        if (error.code === "NOT_AUTHORIZED") throw new AdjustStockError("NOT_AUTHORIZED");
        if (error.code === "INVALID_REFERENCE") throw new AdjustStockError("NOT_FOUND");
        throw new AdjustStockError("PERSISTENCE_FAILED");
      }
      throw new AdjustStockError("PERSISTENCE_FAILED");
    }
  }
}

async function readOperationMarker(transaction: TransactionContext): Promise<string | null> {
  const rows = await transaction.query("select current_setting($1, true) as value", [
    "request.inventory_internal_operation",
  ]);
  const value = rows[0]?.value;
  return typeof value === "string" && value.length > 0 ? value : null;
}

function validateCommand(command: AdjustStockCommand): void {
  if (
    command.quantityDelta === BigInt(0)
    || command.quantityDelta < MIN_ADJUSTMENT
    || command.quantityDelta > MAX_PERSISTED_QUANTITY
    || command.idempotencyKey.trim().length === 0
  ) {
    throw new AdjustStockError("VALIDATION_FAILED");
  }
}

function canonicalFingerprint(command: AdjustStockCommand): string {
  return JSON.stringify({
    businessId: command.businessId,
    locationId: command.locationId,
    productId: command.productId,
    quantityDelta: command.quantityDelta.toString(),
    operationNamespace: ADJUST_STOCK_OPERATION_NAMESPACE,
  });
}

function decodeOutcome(
  record: { readonly requestFingerprint: string; readonly outcome: unknown },
  requestFingerprint: string,
): AdjustStockResult {
  if (record.requestFingerprint !== requestFingerprint || !isAdjustStockOutcome(record.outcome)) {
    throw new AdjustStockError(record.requestFingerprint !== requestFingerprint ? "IDEMPOTENCY_CONFLICT" : "INVALID_STATE");
  }
  return mapOutcome(record.outcome);
}

function isAdjustStockOutcome(value: unknown): value is AdjustStockOutcome {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<AdjustStockOutcome>;
  return candidate.kind === "ADJUST_STOCK"
    && typeof candidate.businessId === "string"
    && typeof candidate.locationId === "string"
    && typeof candidate.productId === "string"
    && typeof candidate.inventoryPositionId === "string"
    && typeof candidate.stockMovementId === "string"
    && candidate.operationNamespace === ADJUST_STOCK_OPERATION_NAMESPACE
    && typeof candidate.idempotencyKey === "string"
    && typeof candidate.actorId === "string"
    && typeof candidate.quantityDelta === "string"
    && typeof candidate.onHandQuantity === "string"
    && typeof candidate.reservedQuantity === "string"
    && typeof candidate.availableQuantity === "string";
}

function mapOutcome(outcome: AdjustStockOutcome): AdjustStockResult {
  return {
    businessId: outcome.businessId as BusinessId,
    locationId: outcome.locationId as LocationId,
    productId: outcome.productId as ProductId,
    inventoryPositionId: outcome.inventoryPositionId as InventoryPositionId,
    stockMovementId: outcome.stockMovementId as StockMovementId,
    operationNamespace: ADJUST_STOCK_OPERATION_NAMESPACE,
    idempotencyKey: outcome.idempotencyKey,
    actorId: outcome.actorId as ActorId,
    quantityDelta: BigInt(outcome.quantityDelta),
    onHandQuantity: BigInt(outcome.onHandQuantity),
    reservedQuantity: BigInt(outcome.reservedQuantity),
    availableQuantity: BigInt(outcome.availableQuantity),
  };
}
