import { randomUUID } from "node:crypto";

import { asProductId, type CatalogRepositoryFactory, CatalogRepositoryError, type ProductId } from "../../../catalog";
import { Capability, hasCapability } from "../../../organization";
import { asActorId, asBusinessId, asLocationId, type ActorId, type BusinessId, type LocationId } from "../../../../shared/primitives/identifiers";
import type { ExecutionContext } from "../../../../shared/primitives/execution-context";
import {
  TransactionCommitError,
  type TransactionContext,
  type TransactionManager,
} from "../../../../shared/primitives/transaction";
import { InventoryPosition, type InventoryPositionState } from "../../domain/inventory-position";
import { asInventoryPositionId, asOutboxEventId, asStockMovementId, type InventoryPositionId, type OutboxEventId, type StockMovementId } from "../../domain/identifiers";

export const RECEIVE_STOCK_OPERATION_NAMESPACE = "inventory.receive-stock" as const;
export const RECEIVE_STOCK_EVENT_TYPE = "inventory.stock_received.v1" as const;

export type StockMovementType = "STOCK_RECEIVED" | "ADJUSTMENT_GAIN" | "ADJUSTMENT_LOSS" | "DAMAGE" | "SALE_SHIPMENT" | "SALE_FULFILLMENT" | "RETURN_RESTOCK";

const MAX_PERSISTED_QUANTITY = BigInt("9223372036854775807");

export interface ReceiveStockCommand {
  readonly businessId: BusinessId;
  readonly locationId: LocationId;
  readonly productId: ProductId;
  readonly quantity: bigint;
  readonly idempotencyKey: string;
}

export interface ReceiveStockResult {
  readonly businessId: BusinessId;
  readonly locationId: LocationId;
  readonly productId: ProductId;
  readonly inventoryPositionId: InventoryPositionId;
  readonly stockMovementId: StockMovementId;
  readonly operationNamespace: typeof RECEIVE_STOCK_OPERATION_NAMESPACE;
  readonly idempotencyKey: string;
  readonly actorId: ActorId;
  readonly receivedQuantity: bigint;
  readonly onHandQuantity: bigint;
  readonly reservedQuantity: bigint;
  readonly availableQuantity: bigint;
}

export interface ReceiveStockExecutionContextProvider {
  getExecutionContext(): Promise<ExecutionContext | null>;
}

export interface InventoryPositionRecord {
  readonly id: InventoryPositionId;
  readonly state: InventoryPositionState;
}

export interface IdempotencyRecord {
  readonly id: string;
  readonly requestFingerprint: string;
  readonly outcome: unknown | null;
}

export type IdempotencyClaim =
  | { readonly kind: "CLAIMED"; readonly recordId: string }
  | { readonly kind: "COMMITTED"; readonly record: IdempotencyRecord };

export interface ClaimIdempotencyInput {
  readonly businessId: BusinessId;
  readonly operationNamespace: string;
  readonly idempotencyKey: string;
  readonly requestFingerprint: string;
  readonly actorId: ActorId;
}

export interface AppendStockMovementInput {
  readonly businessId: BusinessId;
  readonly locationId: LocationId;
  readonly productId: ProductId;
  readonly inventoryPositionId: InventoryPositionId;
  readonly quantityDelta: bigint;
  readonly onHandBefore: bigint;
  readonly onHandAfter: bigint;
  readonly reservedAfter: bigint;
  readonly availableAfter: bigint;
  readonly movementType: StockMovementType;
  readonly sourceReturnId?: string;
  readonly sourceReturnItemId?: string;
  readonly sourceOrderId?: string;
  readonly sourceOrderItemId?: string;
  readonly historicalBundleSource?: "ORDER_ITEM_SNAPSHOT" | "LEGACY_SALE_MOVEMENTS" | null;
  readonly actorId: ActorId;
  readonly operationNamespace: string;
  readonly idempotencyKey: string;
}

export interface AppendOutboxEventInput {
  readonly id: OutboxEventId;
  readonly businessId: BusinessId;
  readonly aggregateType: string;
  readonly aggregateId: string;
  readonly actorId: ActorId;
  readonly operationNamespace: string;
  readonly idempotencyKey: string;
  readonly payload: unknown;
  readonly eventType: string;
}

export interface ReceiveStockEventPayload {
  readonly eventId: string;
  readonly businessId: string;
  readonly locationId: string;
  readonly productId: string;
  readonly inventoryPositionId: string;
  readonly stockMovementId: string;
  readonly receivedQuantity: string;
  readonly resultingOnHand: string;
  readonly resultingReserved: string;
  readonly resultingAvailable: string;
  readonly actorId: string;
  readonly operationNamespace: typeof RECEIVE_STOCK_OPERATION_NAMESPACE;
  readonly idempotencyKey: string;
  readonly occurredAt: string;
}

export interface InventoryRepository {
  claimIdempotency(input: ClaimIdempotencyInput): Promise<IdempotencyClaim>;
  completeIdempotency(recordId: string, outcome: unknown): Promise<void>;
  lockOrCreatePosition(state: InventoryPositionState): Promise<InventoryPositionRecord>;
  savePosition(position: InventoryPositionRecord): Promise<void>;
  appendStockMovement(input: AppendStockMovementInput): Promise<StockMovementId>;
  appendOutboxEvent(input: AppendOutboxEventInput): Promise<void>;
}

export interface InventoryRepositoryFactory {
  forTransaction(context: TransactionContext): InventoryRepository;
}

export type InventoryRepositoryErrorCode =
  | "IDEMPOTENCY_CONFLICT"
  | "INVALID_STATE"
  | "NOT_AUTHORIZED"
  | "PERSISTENCE_FAILED";

export class InventoryRepositoryError extends Error {
  constructor(
    readonly code: InventoryRepositoryErrorCode,
    readonly transactionAborted = false,
    options?: { readonly cause?: unknown },
  ) {
    super(`Inventory persistence failed: ${code}`, options);
    this.name = "InventoryRepositoryError";
  }
}

export type ReceiveStockErrorCode =
  | "UNAUTHENTICATED"
  | "NOT_AUTHORIZED"
  | "VALIDATION_FAILED"
  | "NOT_FOUND"
  | "IDEMPOTENCY_CONFLICT"
  | "INVALID_STATE"
  | "PERSISTENCE_FAILED";

export class ReceiveStockError extends Error {
  constructor(
    readonly code: ReceiveStockErrorCode,
    options?: { readonly cause?: unknown },
  ) {
    super(`ReceiveStock failed: ${code}`, options);
    this.name = "ReceiveStockError";
  }
}

export interface ReceiveStockOutcome {
  readonly kind: "RECEIVE_STOCK";
  readonly businessId: string;
  readonly locationId: string;
  readonly productId: string;
  readonly inventoryPositionId: string;
  readonly stockMovementId: string;
  readonly operationNamespace: typeof RECEIVE_STOCK_OPERATION_NAMESPACE;
  readonly idempotencyKey: string;
  readonly actorId: string;
  readonly receivedQuantity: string;
  readonly onHandQuantity: string;
  readonly reservedQuantity: string;
  readonly availableQuantity: string;
}

export class ReceiveStock {
  constructor(
    private readonly contexts: ReceiveStockExecutionContextProvider,
    private readonly transactions: TransactionManager,
    private readonly inventoryRepositories: InventoryRepositoryFactory,
    private readonly catalogRepositories: CatalogRepositoryFactory,
  ) {}

  async execute(command: ReceiveStockCommand): Promise<ReceiveStockResult> {
    const context = await this.contexts.getExecutionContext();
    if (!context) throw new ReceiveStockError("UNAUTHENTICATED");
    if (
      context.businessId !== command.businessId
      || context.locationId !== command.locationId
      || !hasCapability(context.role, Capability.ADJUST_INVENTORY)
    ) {
      throw new ReceiveStockError("NOT_AUTHORIZED");
    }

    validateCommand(command);
    const requestFingerprint = canonicalReceiveStockFingerprint(command);

    try {
      return await this.transactions.withinActorTransaction(context.actorId, (transaction) =>
        transaction.withOperationScope(RECEIVE_STOCK_OPERATION_NAMESPACE, async (scopedTransaction) => {
          const inventory = this.inventoryRepositories.forTransaction(scopedTransaction);
          const catalog = this.catalogRepositories.forTransaction(scopedTransaction);
          const claim = await inventory.claimIdempotency({
            businessId: command.businessId,
            operationNamespace: RECEIVE_STOCK_OPERATION_NAMESPACE,
            idempotencyKey: command.idempotencyKey,
            requestFingerprint,
            actorId: context.actorId,
          });

          if (claim.kind === "COMMITTED") {
            return decodeOutcome(claim.record, requestFingerprint);
          }

          const product = await catalog.getProduct(command.businessId, command.productId);
          if (!product || product.status !== "ACTIVE" || product.archivedAt) {
            throw new ReceiveStockError("NOT_FOUND");
          }

          const locked = await inventory.lockOrCreatePosition({
            businessId: command.businessId,
            locationId: command.locationId,
            productId: command.productId,
            onHandQuantity: BigInt(0),
            reservedQuantity: BigInt(0),
          });
          const current = InventoryPosition.rehydrate(locked.state);
          if (!current.ok) throw new ReceiveStockError("INVALID_STATE");

          const before = current.value.snapshot;
          const transitioned = current.value.receivePhysical(command.quantity);
          if (!transitioned.ok) throw new ReceiveStockError("VALIDATION_FAILED");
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
            quantityDelta: command.quantity,
            onHandBefore: before.onHandQuantity,
            onHandAfter: after.onHandQuantity,
            reservedAfter: after.reservedQuantity,
            availableAfter: after.availableQuantity,
            movementType: "STOCK_RECEIVED",
            actorId: context.actorId,
            operationNamespace: RECEIVE_STOCK_OPERATION_NAMESPACE,
            idempotencyKey: command.idempotencyKey,
          });
          const eventId = asOutboxEventId(randomUUID());
          const occurredAt = new Date().toISOString();
          const outcome: ReceiveStockOutcome = {
            kind: "RECEIVE_STOCK",
            businessId: command.businessId,
            locationId: command.locationId,
            productId: command.productId,
            inventoryPositionId: locked.id,
            stockMovementId,
            operationNamespace: RECEIVE_STOCK_OPERATION_NAMESPACE,
            idempotencyKey: command.idempotencyKey,
            actorId: context.actorId,
            receivedQuantity: command.quantity.toString(),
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
            operationNamespace: RECEIVE_STOCK_OPERATION_NAMESPACE,
            idempotencyKey: command.idempotencyKey,
            payload: {
              eventId,
              businessId: command.businessId,
              locationId: command.locationId,
              productId: command.productId,
              inventoryPositionId: locked.id,
              stockMovementId,
              receivedQuantity: command.quantity.toString(),
              resultingOnHand: after.onHandQuantity.toString(),
              resultingReserved: after.reservedQuantity.toString(),
              resultingAvailable: after.availableQuantity.toString(),
              actorId: context.actorId,
              operationNamespace: RECEIVE_STOCK_OPERATION_NAMESPACE,
              idempotencyKey: command.idempotencyKey,
              occurredAt,
            },
            eventType: RECEIVE_STOCK_EVENT_TYPE,
          });
          await inventory.completeIdempotency(claim.recordId, outcome);
          return mapOutcome(outcome);
        }),
      );
    } catch (error) {
      throw toReceiveStockError(error);
    }
  }
}

function toReceiveStockError(cause: unknown): ReceiveStockError {
  if (cause instanceof ReceiveStockError) return cause;
  if (cause instanceof TransactionCommitError) return mapCommitError(cause);
  if (cause instanceof InventoryRepositoryError) return mapInventoryRepositoryError(cause);
  if (cause instanceof CatalogRepositoryError) return mapCatalogRepositoryError(cause);
  return new ReceiveStockError("PERSISTENCE_FAILED", { cause });
}

function mapCommitError(error: TransactionCommitError): ReceiveStockError {
  if (error.reason === "NOT_AUTHORIZED") return new ReceiveStockError("NOT_AUTHORIZED", { cause: error });
  if (error.reason === "INVALID_STATE") return new ReceiveStockError("INVALID_STATE", { cause: error });
  return new ReceiveStockError("PERSISTENCE_FAILED", { cause: error });
}

function mapInventoryRepositoryError(error: InventoryRepositoryError): ReceiveStockError {
  if (error.code === "IDEMPOTENCY_CONFLICT") return new ReceiveStockError("IDEMPOTENCY_CONFLICT", { cause: error });
  if (error.code === "NOT_AUTHORIZED") return new ReceiveStockError("NOT_AUTHORIZED", { cause: error });
  if (error.code === "INVALID_STATE") return new ReceiveStockError("INVALID_STATE", { cause: error });
  return new ReceiveStockError("PERSISTENCE_FAILED", { cause: error });
}

function mapCatalogRepositoryError(error: CatalogRepositoryError): ReceiveStockError {
  if (error.code === "NOT_AUTHORIZED") return new ReceiveStockError("NOT_AUTHORIZED", { cause: error });
  if (error.code === "INVALID_REFERENCE") return new ReceiveStockError("NOT_FOUND", { cause: error });
  return new ReceiveStockError("PERSISTENCE_FAILED", { cause: error });
}

function validateCommand(command: ReceiveStockCommand): void {
  if (
    command.quantity <= BigInt(0)
    || command.quantity > MAX_PERSISTED_QUANTITY
    || command.idempotencyKey.trim().length === 0
  ) {
    throw new ReceiveStockError("VALIDATION_FAILED");
  }
}

function canonicalReceiveStockFingerprint(command: ReceiveStockCommand): string {
  return JSON.stringify({
    businessId: command.businessId,
    locationId: command.locationId,
    productId: command.productId,
    quantity: command.quantity.toString(),
    operationNamespace: RECEIVE_STOCK_OPERATION_NAMESPACE,
  });
}

function decodeOutcome(record: IdempotencyRecord, requestFingerprint: string): ReceiveStockResult {
  if (record.requestFingerprint !== requestFingerprint) {
    throw new ReceiveStockError("IDEMPOTENCY_CONFLICT");
  }
  if (!record.outcome || !isReceiveStockOutcome(record.outcome)) {
    throw new ReceiveStockError("INVALID_STATE");
  }
  return mapOutcome(record.outcome);
}

function isReceiveStockOutcome(value: unknown): value is ReceiveStockOutcome {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  if (Object.getOwnPropertyDescriptor(value, "kind")?.value !== "RECEIVE_STOCK") return false;
  if (Object.getOwnPropertyDescriptor(value, "operationNamespace")?.value !== RECEIVE_STOCK_OPERATION_NAMESPACE) return false;
  const fields: readonly [string, boolean][] = [
    ["businessId", false], ["locationId", false], ["productId", false], ["inventoryPositionId", false],
    ["stockMovementId", false], ["idempotencyKey", false], ["actorId", false],
    ["receivedQuantity", true], ["onHandQuantity", true], ["reservedQuantity", true], ["availableQuantity", true],
  ];
  return fields.every(([key, isQuantity]) => {
    const desc = Object.getOwnPropertyDescriptor(value, key);
    return desc !== undefined && "value" in desc && typeof desc.value === "string" && (!isQuantity || /^\d+$/u.test(desc.value));
  });
}

function mapOutcome(outcome: ReceiveStockOutcome): ReceiveStockResult {
  const productId: ProductId = asProductId(outcome.productId);
  return {
    businessId: asBusinessId(outcome.businessId),
    locationId: asLocationId(outcome.locationId),
    productId,
    inventoryPositionId: asInventoryPositionId(outcome.inventoryPositionId),
    stockMovementId: asStockMovementId(outcome.stockMovementId),
    operationNamespace: outcome.operationNamespace,
    idempotencyKey: outcome.idempotencyKey,
    actorId: asActorId(outcome.actorId),
    receivedQuantity: BigInt(outcome.receivedQuantity),
    onHandQuantity: BigInt(outcome.onHandQuantity),
    reservedQuantity: BigInt(outcome.reservedQuantity),
    availableQuantity: BigInt(outcome.availableQuantity),
  };
}
