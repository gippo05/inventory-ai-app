import { randomUUID } from "node:crypto";

import {
  asProductId,
  CatalogRepositoryError,
  type CatalogRepositoryFactory,
  type ProductId,
} from "../../../catalog";
import { Capability, hasCapability } from "../../../organization";
import { asActorId, asBusinessId, asLocationId, type ActorId, type BusinessId, type LocationId } from "../../../../shared/primitives/identifiers";
import type { ExecutionContext } from "../../../../shared/primitives/execution-context";
import {
  TransactionCommitError,
  type TransactionContext,
  type TransactionManager,
} from "../../../../shared/primitives/transaction";
import { InventoryPosition } from "../../domain/inventory-position";
import { asInventoryPositionId, asOutboxEventId, asStockMovementId, type InventoryPositionId, type StockMovementId } from "../../domain/identifiers";
import {
  InventoryRepositoryError,
  type InventoryPositionRecord,
  type InventoryRepositoryFactory,
  type StockMovementType,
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
  constructor(
    readonly code: AdjustStockErrorCode,
    options?: { readonly cause?: unknown },
  ) {
    super(`AdjustStock failed: ${code}`, options);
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
      return await this.transactions.withinActorTransaction(context.actorId, (transaction) =>
        transaction.withOperationScope(ADJUST_STOCK_OPERATION_NAMESPACE, (scopedTransaction) =>
          this.adjustInScope(scopedTransaction, { command, context, requestFingerprint }),
        ),
      );
    } catch (error) {
      if (error instanceof AdjustStockError) throw error;
      if (error instanceof TransactionCommitError) throw mapAdjustCommitError(error);
      if (error instanceof InventoryRepositoryError) throw mapAdjustInventoryError(error);
      if (error instanceof CatalogRepositoryError) throw mapAdjustCatalogError(error);
      throw new AdjustStockError("PERSISTENCE_FAILED", { cause: error });
    }
  }

  private async adjustInScope(
    scopedTransaction: TransactionContext,
    input: { readonly command: AdjustStockCommand; readonly context: ExecutionContext; readonly requestFingerprint: string },
  ): Promise<AdjustStockResult> {
    const { command, context, requestFingerprint } = input;
    const inventory = this.inventoryRepositories.forTransaction(scopedTransaction);
    const claim = await inventory.claimIdempotency({
      businessId: command.businessId,
      operationNamespace: ADJUST_STOCK_OPERATION_NAMESPACE,
      idempotencyKey: command.idempotencyKey,
      requestFingerprint,
      actorId: context.actorId,
    });

    if (claim.kind === "COMMITTED") return decodeOutcome(claim.record, requestFingerprint);

    const catalog = this.catalogRepositories.forTransaction(scopedTransaction);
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
    const { before, after, movementType } = computeAdjustmentTransition(locked.state, command.quantityDelta);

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
      movementType,
      actorId: context.actorId,
      operationNamespace: ADJUST_STOCK_OPERATION_NAMESPACE,
      idempotencyKey: command.idempotencyKey,
    });

    const eventId = asOutboxEventId(randomUUID());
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
  }
}

function computeAdjustmentTransition(
  state: InventoryPositionRecord["state"],
  quantityDelta: bigint,
) {
  const current = InventoryPosition.rehydrate(state);
  if (!current.ok) throw new AdjustStockError("INVALID_STATE");
  const isGain = quantityDelta > BigInt(0);
  const transitioned = isGain
    ? current.value.adjustGain(quantityDelta)
    : current.value.adjustLoss(-quantityDelta);
  if (!transitioned.ok) throw new AdjustStockError("VALIDATION_FAILED");
  const movementType: StockMovementType = isGain ? "ADJUSTMENT_GAIN" : "ADJUSTMENT_LOSS";
  return { before: current.value.snapshot, after: transitioned.value.snapshot, movementType };
}

function mapAdjustCommitError(error: TransactionCommitError): AdjustStockError {
  if (error.reason === "NOT_AUTHORIZED") return new AdjustStockError("NOT_AUTHORIZED", { cause: error });
  if (error.reason === "INVALID_STATE") return new AdjustStockError("INVALID_STATE", { cause: error });
  return new AdjustStockError("PERSISTENCE_FAILED", { cause: error });
}

function mapAdjustInventoryError(error: InventoryRepositoryError): AdjustStockError {
  if (error.code === "IDEMPOTENCY_CONFLICT") return new AdjustStockError("IDEMPOTENCY_CONFLICT", { cause: error });
  if (error.code === "NOT_AUTHORIZED") return new AdjustStockError("NOT_AUTHORIZED", { cause: error });
  if (error.code === "INVALID_STATE") return new AdjustStockError("INVALID_STATE", { cause: error });
  return new AdjustStockError("PERSISTENCE_FAILED", { cause: error });
}

function mapAdjustCatalogError(error: CatalogRepositoryError): AdjustStockError {
  if (error.code === "NOT_AUTHORIZED") return new AdjustStockError("NOT_AUTHORIZED", { cause: error });
  if (error.code === "INVALID_REFERENCE") return new AdjustStockError("NOT_FOUND", { cause: error });
  return new AdjustStockError("PERSISTENCE_FAILED", { cause: error });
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
    throw new AdjustStockError(record.requestFingerprint === requestFingerprint ? "INVALID_STATE" : "IDEMPOTENCY_CONFLICT");
  }
  return mapOutcome(record.outcome);
}

function isAdjustStockOutcome(value: unknown): value is AdjustStockOutcome {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  if (!("kind" in value) || value.kind !== "ADJUST_STOCK") return false;
  if (!("operationNamespace" in value) || value.operationNamespace !== ADJUST_STOCK_OPERATION_NAMESPACE) return false;
  if (!("quantityDelta" in value) || typeof value.quantityDelta !== "string" || !/^-?\d+$/u.test(value.quantityDelta)) return false;
  const requiredStrings = [
    "businessId", "locationId", "productId", "inventoryPositionId",
    "stockMovementId", "idempotencyKey", "actorId",
  ] as const;
  const nonNegativeBalances = ["onHandQuantity", "reservedQuantity", "availableQuantity"] as const;
  const hasStrings = requiredStrings.every((field) => {
    const entry = Object.getOwnPropertyDescriptor(value, field);
    return entry !== undefined && "value" in entry && typeof entry.value === "string";
  });
  const hasBalances = nonNegativeBalances.every((field) => {
    const entry = Object.getOwnPropertyDescriptor(value, field);
    return entry !== undefined && "value" in entry && typeof entry.value === "string" && /^\d+$/u.test(entry.value);
  });
  return hasStrings && hasBalances;
}

function mapOutcome(outcome: AdjustStockOutcome): AdjustStockResult {
  return {
    businessId: asBusinessId(outcome.businessId),
    locationId: asLocationId(outcome.locationId),
    productId: asProductId(outcome.productId),
    inventoryPositionId: asInventoryPositionId(outcome.inventoryPositionId),
    stockMovementId: asStockMovementId(outcome.stockMovementId),
    operationNamespace: ADJUST_STOCK_OPERATION_NAMESPACE,
    idempotencyKey: outcome.idempotencyKey,
    actorId: asActorId(outcome.actorId),
    quantityDelta: BigInt(outcome.quantityDelta),
    onHandQuantity: BigInt(outcome.onHandQuantity),
    reservedQuantity: BigInt(outcome.reservedQuantity),
    availableQuantity: BigInt(outcome.availableQuantity),
  };
}
