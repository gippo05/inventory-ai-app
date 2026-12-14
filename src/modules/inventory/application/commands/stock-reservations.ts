import { randomUUID } from "node:crypto";

import {
  CatalogRepositoryError,
  type BundleId,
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
import type {
  InventoryPositionId,
  OutboxEventId,
  StockMovementId,
  StockReservationId,
} from "../../domain/identifiers";
import {
  InventoryRepositoryError,
  type InventoryPositionRecord,
  type InventoryRepository,
  type IdempotencyRecord,
} from "./receive-stock";

export const RESERVE_STOCK_OPERATION_NAMESPACE = "inventory.reserve" as const;
export const RELEASE_STOCK_OPERATION_NAMESPACE = "inventory.release" as const;
export const CONSUME_STOCK_OPERATION_NAMESPACE = "inventory.consume" as const;
export const RESERVE_STOCK_EVENT_TYPE = "inventory.stock_reserved.v1" as const;
export const RELEASE_STOCK_EVENT_TYPE = "inventory.stock_released.v1" as const;
export const CONSUME_STOCK_EVENT_TYPE = "inventory.stock_consumed.v1" as const;
export const RESERVE_BUNDLE_OPERATION_NAMESPACE = "inventory.reserve-bundle" as const;
export const RESERVE_BUNDLE_EVENT_TYPE = "inventory.bundle_reserved.v1" as const;

const MAX_PERSISTED_QUANTITY = BigInt("9223372036854775807");
const INTERNAL_RESERVATION_OPERATION_SETTING = "request.inventory_internal_operation";

async function markInternalReservationOperation(
  transaction: TransactionContext,
  operationNamespace: string,
): Promise<void> {
  await transaction.query(
    "select set_config($1, $2, true)",
    [INTERNAL_RESERVATION_OPERATION_SETTING, operationNamespace],
  );
}

async function withInternalReservationOperation<T>(
  transaction: TransactionContext,
  operationNamespace: string,
  work: () => Promise<T>,
): Promise<T> {
  const previous = await readOperationMarker(transaction);
  let markerSet = false;
  let transactionAborted = false;
  try {
    await markInternalReservationOperation(transaction, operationNamespace);
    markerSet = true;
    return await work();
  } catch (error) {
    if (error instanceof InventoryRepositoryError) {
      transactionAborted = error.transactionAborted;
    } else if (error instanceof CatalogRepositoryError) {
      transactionAborted = error.transactionAborted;
    } else if (!(error instanceof StockReservationError) && isPostgresError(error)) {
      // Unknown provider errors may have aborted the transaction; do not issue
      // follow-up SQL against an aborted caller-owned transaction.
      transactionAborted = true;
    }
    throw error;
  } finally {
    if (markerSet && !transactionAborted) {
      await transaction.query("select set_config($1, $2, true)", [
        INTERNAL_RESERVATION_OPERATION_SETTING,
        previous ?? "",
      ]);
    }
  }
}

async function readOperationMarker(transaction: TransactionContext): Promise<string | null> {
  const rows = await transaction.query("select current_setting($1, true) as value", [
    INTERNAL_RESERVATION_OPERATION_SETTING,
  ]);
  const value = rows[0]?.value;
  return typeof value === "string" && value.length > 0 ? value : null;
}

export type StockReservationStatus = "ACTIVE" | "RELEASED" | "CONSUMED";

export interface StockReservationRecord {
  readonly id: StockReservationId;
  readonly businessId: BusinessId;
  readonly inventoryPositionId: InventoryPositionId;
  readonly productId: ProductId;
  readonly locationId: LocationId;
  readonly quantity: bigint;
  readonly sourceNamespace: string;
  readonly sourceReference: string;
  readonly sourceLineReference: string | null;
  readonly status: StockReservationStatus;
  readonly consumedStockMovementId: StockMovementId | null;
  readonly actorId: ActorId;
}

export interface FindReservationBySourceInput {
  readonly businessId: BusinessId;
  readonly sourceNamespace: string;
  readonly sourceReference: string;
  readonly sourceLineReference: string | null;
}

export interface CreateReservationInput extends FindReservationBySourceInput {
  readonly inventoryPositionId: InventoryPositionId;
  readonly productId: ProductId;
  readonly locationId: LocationId;
  readonly quantity: bigint;
  readonly actorId: ActorId;
}

export interface ReservationCreation {
  readonly created: boolean;
  readonly record: StockReservationRecord;
}

export interface StockReservationRepository extends InventoryRepository {
  findReservationBySource(input: FindReservationBySourceInput): Promise<StockReservationRecord | null>;
  lockReservationsBySource(input: {
    readonly businessId: BusinessId;
    readonly sourceNamespace: string;
    readonly sourceReference: string;
  }): Promise<readonly StockReservationRecord[]>;
  createReservation(input: CreateReservationInput): Promise<ReservationCreation>;
  lockReservation(businessId: BusinessId, reservationId: StockReservationId): Promise<StockReservationRecord | null>;
  updateReservationStatus(
    businessId: BusinessId,
    reservationId: StockReservationId,
    status: StockReservationStatus,
    consumedStockMovementId: StockMovementId | null,
  ): Promise<StockReservationRecord>;
}

export interface StockReservationRepositoryFactory {
  forTransaction(context: TransactionContext): StockReservationRepository;
}

export interface ReserveStockCommand {
  readonly businessId: BusinessId;
  readonly locationId: LocationId;
  readonly productId: ProductId;
  readonly quantity: bigint;
  readonly sourceNamespace: string;
  readonly sourceReference: string;
  readonly sourceLineReference?: string | null;
  readonly idempotencyKey: string;
}

export interface ReleaseStockCommand {
  readonly businessId: BusinessId;
  readonly locationId: LocationId;
  readonly reservationId: StockReservationId;
  readonly idempotencyKey: string;
}

export interface ConsumeStockCommand {
  readonly businessId: BusinessId;
  readonly locationId: LocationId;
  readonly reservationId: StockReservationId;
  readonly idempotencyKey: string;
}

export interface ReserveBundleCommand {
  readonly businessId: BusinessId;
  readonly locationId: LocationId;
  readonly bundleId: BundleId;
  readonly quantity: bigint;
  readonly sourceNamespace: string;
  readonly sourceReference: string;
  readonly sourceLineReference?: string | null;
  readonly idempotencyKey: string;
}

export type ReservationOperationNamespace =
  | typeof RESERVE_STOCK_OPERATION_NAMESPACE
  | typeof RELEASE_STOCK_OPERATION_NAMESPACE
  | typeof CONSUME_STOCK_OPERATION_NAMESPACE;

export interface StockReservationResult {
  readonly businessId: BusinessId;
  readonly locationId: LocationId;
  readonly productId: ProductId;
  readonly reservationId: StockReservationId;
  readonly quantity: bigint;
  readonly sourceNamespace: string;
  readonly sourceReference: string;
  readonly sourceLineReference: string | null;
  readonly status: StockReservationStatus;
  readonly stockMovementId: StockMovementId | null;
  readonly operationNamespace: ReservationOperationNamespace;
  readonly idempotencyKey: string;
  readonly actorId: ActorId;
  readonly onHandQuantity: bigint;
  readonly reservedQuantity: bigint;
  readonly availableQuantity: bigint;
}

export interface BundleReservationComponentResult {
  readonly reservationId: StockReservationId;
  readonly productId: ProductId;
  readonly quantity: bigint;
  readonly sourceLineReference: string;
  readonly status: "ACTIVE";
  readonly onHandQuantity: bigint;
  readonly reservedQuantity: bigint;
  readonly availableQuantity: bigint;
}

export interface ReserveBundleResult {
  readonly businessId: BusinessId;
  readonly locationId: LocationId;
  readonly bundleId: BundleId;
  readonly quantity: bigint;
  readonly sourceNamespace: string;
  readonly sourceReference: string;
  readonly sourceLineReference: string | null;
  readonly componentReservations: readonly BundleReservationComponentResult[];
  readonly operationNamespace: typeof RESERVE_BUNDLE_OPERATION_NAMESPACE;
  readonly idempotencyKey: string;
  readonly actorId: ActorId;
}

export interface StockReservationExecutionContextProvider {
  getExecutionContext(): Promise<ExecutionContext | null>;
}

export type StockReservationErrorCode =
  | "UNAUTHENTICATED"
  | "NOT_AUTHORIZED"
  | "VALIDATION_FAILED"
  | "NOT_FOUND"
  | "INVALID_STATE"
  | "IDEMPOTENCY_CONFLICT"
  | "RESERVATION_CONFLICT"
  | "PERSISTENCE_FAILED";

export class StockReservationError extends Error {
  constructor(readonly code: StockReservationErrorCode) {
    super(`Stock reservation failed: ${code}`);
    this.name = "StockReservationError";
  }
}

interface StockReservationOutcome {
  readonly kind: "STOCK_RESERVATION";
  readonly businessId: string;
  readonly locationId: string;
  readonly productId: string;
  readonly reservationId: string;
  readonly quantity: string;
  readonly sourceNamespace: string;
  readonly sourceReference: string;
  readonly sourceLineReference: string | null;
  readonly status: StockReservationStatus;
  readonly stockMovementId: string | null;
  readonly operationNamespace: ReservationOperationNamespace;
  readonly idempotencyKey: string;
  readonly actorId: string;
  readonly onHandQuantity: string;
  readonly reservedQuantity: string;
  readonly availableQuantity: string;
}

interface BundleReservationOutcome {
  readonly kind: "BUNDLE_RESERVATION";
  readonly businessId: string;
  readonly locationId: string;
  readonly bundleId: string;
  readonly quantity: string;
  readonly sourceNamespace: string;
  readonly sourceReference: string;
  readonly sourceLineReference: string | null;
  readonly componentReservations: readonly {
    readonly reservationId: string;
    readonly productId: string;
    readonly quantity: string;
    readonly sourceLineReference: string;
    readonly status: "ACTIVE";
    readonly onHandQuantity: string;
    readonly reservedQuantity: string;
    readonly availableQuantity: string;
  }[];
  readonly operationNamespace: typeof RESERVE_BUNDLE_OPERATION_NAMESPACE;
  readonly idempotencyKey: string;
  readonly actorId: string;
}

export class ReserveStock {
  constructor(
    private readonly contexts: StockReservationExecutionContextProvider,
    private readonly transactions: TransactionManager,
    private readonly repositories: StockReservationRepositoryFactory,
    private readonly catalogs: CatalogRepositoryFactory,
  ) {}

  async execute(command: ReserveStockCommand): Promise<StockReservationResult> {
    const context = await authorize(this.contexts, command.businessId, command.locationId);
    const normalized = normalizeReserveCommand(command);
    const requestFingerprint = reserveFingerprint(normalized);

    try {
      return await this.transactions.withinActorTransaction(context.actorId, async (transaction) => {
        return withInternalReservationOperation(transaction, RESERVE_STOCK_OPERATION_NAMESPACE, async () => {
          const inventory = this.repositories.forTransaction(transaction);
          const claim = await inventory.claimIdempotency({
          businessId: normalized.businessId,
          operationNamespace: RESERVE_STOCK_OPERATION_NAMESPACE,
          idempotencyKey: normalized.idempotencyKey,
          requestFingerprint,
          actorId: context.actorId,
        });
          if (claim.kind === "COMMITTED") return decodeOutcome(claim.record, requestFingerprint);

          const existing = await inventory.findReservationBySource({
          businessId: normalized.businessId,
          sourceNamespace: normalized.sourceNamespace,
          sourceReference: normalized.sourceReference,
          sourceLineReference: normalized.sourceLineReference,
        });
          if (existing) {
          if (!sameReserveIdentity(existing, normalized) || existing.status !== "ACTIVE") {
            throw new StockReservationError("RESERVATION_CONFLICT");
          }
          const locked = await inventory.lockOrCreatePosition({
            businessId: existing.businessId,
            locationId: existing.locationId,
            productId: existing.productId,
            onHandQuantity: BigInt(0),
            reservedQuantity: BigInt(0),
          });
          const outcome = createOutcome(existing, locked.state, RESERVE_STOCK_OPERATION_NAMESPACE, normalized.idempotencyKey, context.actorId);
          await inventory.completeIdempotency(claim.recordId, outcome);
          return mapOutcome(outcome);
        }

          const catalog = this.catalogs.forTransaction(transaction);
          const product = await catalog.getProduct(normalized.businessId, normalized.productId);
        if (!product || product.status !== "ACTIVE" || product.archivedAt) {
          throw new StockReservationError("NOT_FOUND");
        }

          const locked = await inventory.lockOrCreatePosition({
          businessId: normalized.businessId,
          locationId: normalized.locationId,
          productId: normalized.productId,
          onHandQuantity: BigInt(0),
          reservedQuantity: BigInt(0),
        });
          const current = rehydratePosition(locked.state);
        const transitioned = current.reserve(normalized.quantity);
        if (!transitioned.ok) throw new StockReservationError("VALIDATION_FAILED");
          const after = transitioned.value.snapshot;
          const creation = await inventory.createReservation({
          businessId: normalized.businessId,
          inventoryPositionId: locked.id,
          productId: normalized.productId,
          locationId: normalized.locationId,
          quantity: normalized.quantity,
          sourceNamespace: normalized.sourceNamespace,
          sourceReference: normalized.sourceReference,
          sourceLineReference: normalized.sourceLineReference,
          actorId: context.actorId,
        });
          if (!creation.created) {
          if (!sameReserveIdentity(creation.record, normalized) || creation.record.status !== "ACTIVE") {
            throw new StockReservationError("RESERVATION_CONFLICT");
          }
          const outcome = createOutcome(creation.record, locked.state, RESERVE_STOCK_OPERATION_NAMESPACE, normalized.idempotencyKey, context.actorId);
          await inventory.completeIdempotency(claim.recordId, outcome);
          return mapOutcome(outcome);
        }

          await inventory.savePosition({
          id: locked.id,
          state: {
            businessId: after.businessId,
            locationId: after.locationId,
            productId: after.productId,
            onHandQuantity: after.onHandQuantity,
            reservedQuantity: after.reservedQuantity,
          },
        });
          const outcome = createOutcome(creation.record, after, RESERVE_STOCK_OPERATION_NAMESPACE, normalized.idempotencyKey, context.actorId);
          await appendReservationEvent(inventory, outcome, RESERVE_STOCK_EVENT_TYPE);
          await inventory.completeIdempotency(claim.recordId, outcome);
          return mapOutcome(outcome);
        });
      });
    } catch (error) {
      throw mapReservationFailure(error);
    }
  }
}

export class ReserveBundleStock {
  constructor(
    private readonly contexts: StockReservationExecutionContextProvider,
    private readonly transactions: TransactionManager,
    private readonly repositories: StockReservationRepositoryFactory,
    private readonly catalogs: CatalogRepositoryFactory,
  ) {}

  async execute(command: ReserveBundleCommand): Promise<ReserveBundleResult> {
    const context = await authorize(this.contexts, command.businessId, command.locationId);
    const normalized = normalizeBundleCommand(command);
    const requestFingerprint = bundleFingerprint(normalized);

    try {
      return await this.transactions.withinActorTransaction(context.actorId, async (transaction) => {
        return withInternalReservationOperation(transaction, RESERVE_BUNDLE_OPERATION_NAMESPACE, async () => {
          const inventory = this.repositories.forTransaction(transaction);
          const catalog = this.catalogs.forTransaction(transaction);
          const claim = await inventory.claimIdempotency({
          businessId: normalized.businessId,
          operationNamespace: RESERVE_BUNDLE_OPERATION_NAMESPACE,
          idempotencyKey: normalized.idempotencyKey,
          requestFingerprint,
          actorId: context.actorId,
        });
          if (claim.kind === "COMMITTED") return decodeBundleOutcome(claim.record, requestFingerprint);

          const bundle = await catalog.getBundle(normalized.businessId, normalized.bundleId);
        if (!bundle || bundle.status !== "ACTIVE" || bundle.archivedAt || bundle.components.length === 0) {
          throw new StockReservationError("NOT_FOUND");
        }

          const components = [...bundle.components].sort((left, right) => left.productId.localeCompare(right.productId));
          const results: Array<BundleReservationOutcome["componentReservations"][number]> = [];
        for (const component of components) {
          const componentQuantity = normalized.quantity * component.requiredQuantity;
          if (componentQuantity <= BigInt(0) || componentQuantity > MAX_PERSISTED_QUANTITY) {
            throw new StockReservationError("VALIDATION_FAILED");
          }
          const sourceLineReference = `${normalized.sourceLineReference ?? "bundle"}:component:${component.productId}`;
          const existing = await inventory.findReservationBySource({
            businessId: normalized.businessId,
            sourceNamespace: normalized.sourceNamespace,
            sourceReference: normalized.sourceReference,
            sourceLineReference,
          });
          if (existing) {
            if (existing.productId !== component.productId || existing.locationId !== normalized.locationId
              || existing.quantity !== componentQuantity || existing.status !== "ACTIVE") {
              throw new StockReservationError("RESERVATION_CONFLICT");
            }
            const locked = await inventory.lockOrCreatePosition({
              businessId: existing.businessId,
              locationId: existing.locationId,
              productId: existing.productId,
              onHandQuantity: BigInt(0),
              reservedQuantity: BigInt(0),
            });
            results.push(bundleComponentOutcome(existing, locked.state, sourceLineReference));
            continue;
          }

          const product = await catalog.getProduct(normalized.businessId, component.productId);
          if (!product || product.status !== "ACTIVE" || product.archivedAt) {
            throw new StockReservationError("NOT_FOUND");
          }
          const locked = await inventory.lockOrCreatePosition({
            businessId: normalized.businessId,
            locationId: normalized.locationId,
            productId: component.productId,
            onHandQuantity: BigInt(0),
            reservedQuantity: BigInt(0),
          });
          const current = rehydratePosition(locked.state);
          const transitioned = current.reserve(componentQuantity);
          if (!transitioned.ok) throw new StockReservationError("VALIDATION_FAILED");
          const after = transitioned.value.snapshot;
          const creation = await inventory.createReservation({
            businessId: normalized.businessId,
            inventoryPositionId: locked.id,
            productId: component.productId,
            locationId: normalized.locationId,
            quantity: componentQuantity,
            sourceNamespace: normalized.sourceNamespace,
            sourceReference: normalized.sourceReference,
            sourceLineReference,
            actorId: context.actorId,
          });
          if (!creation.created) {
            if (creation.record.productId !== component.productId || creation.record.locationId !== normalized.locationId
              || creation.record.quantity !== componentQuantity || creation.record.status !== "ACTIVE") {
              throw new StockReservationError("RESERVATION_CONFLICT");
            }
            results.push(bundleComponentOutcome(creation.record, locked.state, sourceLineReference));
            continue;
          }
          await inventory.savePosition(toPositionRecord(locked.id, after));
          results.push(bundleComponentOutcome(creation.record, after, sourceLineReference));
        }

          const outcome: BundleReservationOutcome = {
          kind: "BUNDLE_RESERVATION",
          businessId: normalized.businessId,
          locationId: normalized.locationId,
          bundleId: normalized.bundleId,
          quantity: normalized.quantity.toString(),
          sourceNamespace: normalized.sourceNamespace,
          sourceReference: normalized.sourceReference,
          sourceLineReference: normalized.sourceLineReference,
          componentReservations: results,
          operationNamespace: RESERVE_BUNDLE_OPERATION_NAMESPACE,
          idempotencyKey: normalized.idempotencyKey,
          actorId: context.actorId,
        };
          const eventId = randomUUID() as OutboxEventId;
          await inventory.appendOutboxEvent({
          id: eventId,
          businessId: normalized.businessId,
          aggregateType: "STOCK_RESERVATION_BUNDLE",
          aggregateId: normalized.bundleId,
          actorId: context.actorId,
          operationNamespace: RESERVE_BUNDLE_OPERATION_NAMESPACE,
          idempotencyKey: normalized.idempotencyKey,
          eventType: RESERVE_BUNDLE_EVENT_TYPE,
          payload: {
            eventId,
            businessId: normalized.businessId,
            locationId: normalized.locationId,
            bundleId: normalized.bundleId,
            quantity: normalized.quantity.toString(),
            sourceNamespace: normalized.sourceNamespace,
            sourceReference: normalized.sourceReference,
            sourceLineReference: normalized.sourceLineReference,
            componentReservations: results,
            actorId: context.actorId,
            operationNamespace: RESERVE_BUNDLE_OPERATION_NAMESPACE,
            idempotencyKey: normalized.idempotencyKey,
            occurredAt: new Date().toISOString(),
          },
        });
          await inventory.completeIdempotency(claim.recordId, outcome);
          return mapBundleOutcome(outcome);
        });
      });
    } catch (error) {
      throw mapReservationFailure(error);
    }
  }
}

export class ReleaseStock {
  constructor(
    private readonly contexts: StockReservationExecutionContextProvider,
    private readonly transactions: TransactionManager,
    private readonly repositories: StockReservationRepositoryFactory,
  ) {}

  async execute(command: ReleaseStockCommand): Promise<StockReservationResult> {
    const context = await authorize(this.contexts, command.businessId, command.locationId);
    validateLifecycleKey(command.idempotencyKey);
    const requestFingerprint = lifecycleFingerprint(command, RELEASE_STOCK_OPERATION_NAMESPACE);

    try {
      return await this.transactions.withinActorTransaction(context.actorId, async (transaction) => {
        return withInternalReservationOperation(transaction, RELEASE_STOCK_OPERATION_NAMESPACE, async () => {
          const inventory = this.repositories.forTransaction(transaction);
          const claim = await inventory.claimIdempotency({
          businessId: command.businessId,
          operationNamespace: RELEASE_STOCK_OPERATION_NAMESPACE,
          idempotencyKey: command.idempotencyKey,
          requestFingerprint,
          actorId: context.actorId,
        });
          if (claim.kind === "COMMITTED") return decodeOutcome(claim.record, requestFingerprint);

          const reservation = await inventory.lockReservation(command.businessId, command.reservationId);
        if (!reservation) throw new StockReservationError("NOT_FOUND");
        if (reservation.locationId !== command.locationId) throw new StockReservationError("NOT_AUTHORIZED");
          const locked = await inventory.lockOrCreatePosition({
          businessId: reservation.businessId,
          locationId: reservation.locationId,
          productId: reservation.productId,
          onHandQuantity: BigInt(0),
          reservedQuantity: BigInt(0),
        });
        if (reservation.status === "CONSUMED") throw new StockReservationError("INVALID_STATE");
        if (reservation.status === "RELEASED") {
          const outcome = createOutcome(reservation, locked.state, RELEASE_STOCK_OPERATION_NAMESPACE, command.idempotencyKey, context.actorId);
          await inventory.completeIdempotency(claim.recordId, outcome);
          return mapOutcome(outcome);
        }

        const current = rehydratePosition(locked.state);
        const transitioned = current.releaseReservation(reservation.quantity);
        if (!transitioned.ok) throw new StockReservationError("INVALID_STATE");
        const after = transitioned.value.snapshot;
        await inventory.savePosition(toPositionRecord(locked.id, after));
        const released = await inventory.updateReservationStatus(
          command.businessId,
          command.reservationId,
          "RELEASED",
          null,
        );
          const outcome = createOutcome(released, after, RELEASE_STOCK_OPERATION_NAMESPACE, command.idempotencyKey, context.actorId);
          await appendReservationEvent(inventory, outcome, RELEASE_STOCK_EVENT_TYPE);
          await inventory.completeIdempotency(claim.recordId, outcome);
          return mapOutcome(outcome);
        });
      });
    } catch (error) {
      throw mapReservationFailure(error);
    }
  }
}

export class ConsumeStock {
  constructor(
    private readonly contexts: StockReservationExecutionContextProvider,
    private readonly transactions: TransactionManager,
    private readonly repositories: StockReservationRepositoryFactory,
  ) {}

  async execute(command: ConsumeStockCommand): Promise<StockReservationResult> {
    const context = await authorize(this.contexts, command.businessId, command.locationId);
    validateLifecycleKey(command.idempotencyKey);
    const requestFingerprint = lifecycleFingerprint(command, CONSUME_STOCK_OPERATION_NAMESPACE);

    try {
      return await this.transactions.withinActorTransaction(context.actorId, async (transaction) => {
        return withInternalReservationOperation(transaction, CONSUME_STOCK_OPERATION_NAMESPACE, async () => {
          const inventory = this.repositories.forTransaction(transaction);
          const claim = await inventory.claimIdempotency({
          businessId: command.businessId,
          operationNamespace: CONSUME_STOCK_OPERATION_NAMESPACE,
          idempotencyKey: command.idempotencyKey,
          requestFingerprint,
          actorId: context.actorId,
        });
          if (claim.kind === "COMMITTED") return decodeOutcome(claim.record, requestFingerprint);

          const reservation = await inventory.lockReservation(command.businessId, command.reservationId);
        if (!reservation) throw new StockReservationError("NOT_FOUND");
        if (reservation.locationId !== command.locationId) throw new StockReservationError("NOT_AUTHORIZED");
          const locked = await inventory.lockOrCreatePosition({
          businessId: reservation.businessId,
          locationId: reservation.locationId,
          productId: reservation.productId,
          onHandQuantity: BigInt(0),
          reservedQuantity: BigInt(0),
        });
        if (reservation.status === "RELEASED") throw new StockReservationError("INVALID_STATE");
        if (reservation.status === "CONSUMED") {
          const outcome = createOutcome(reservation, locked.state, CONSUME_STOCK_OPERATION_NAMESPACE, command.idempotencyKey, context.actorId);
          await inventory.completeIdempotency(claim.recordId, outcome);
          return mapOutcome(outcome);
        }

        const current = rehydratePosition(locked.state);
        const transitioned = current.consumeReserved(reservation.quantity);
        if (!transitioned.ok) throw new StockReservationError("INVALID_STATE");
        const before = current.snapshot;
        const after = transitioned.value.snapshot;
        await inventory.savePosition(toPositionRecord(locked.id, after));
        const stockMovementId = await inventory.appendStockMovement({
          businessId: reservation.businessId,
          locationId: reservation.locationId,
          productId: reservation.productId,
          inventoryPositionId: locked.id,
          quantityDelta: -reservation.quantity,
          onHandBefore: before.onHandQuantity,
          onHandAfter: after.onHandQuantity,
          reservedAfter: after.reservedQuantity,
          availableAfter: after.availableQuantity,
          movementType: "SALE_SHIPMENT",
          actorId: context.actorId,
          operationNamespace: CONSUME_STOCK_OPERATION_NAMESPACE,
          idempotencyKey: command.idempotencyKey,
        });
        const consumed = await inventory.updateReservationStatus(
          command.businessId,
          command.reservationId,
          "CONSUMED",
          stockMovementId,
        );
          const outcome = createOutcome(consumed, after, CONSUME_STOCK_OPERATION_NAMESPACE, command.idempotencyKey, context.actorId);
          await appendReservationEvent(inventory, outcome, CONSUME_STOCK_EVENT_TYPE);
          await inventory.completeIdempotency(claim.recordId, outcome);
          return mapOutcome(outcome);
        });
      });
    } catch (error) {
      throw mapReservationFailure(error);
    }
  }
}

async function authorize(
  contexts: StockReservationExecutionContextProvider,
  businessId: BusinessId,
  locationId: LocationId,
): Promise<ExecutionContext> {
  const context = await contexts.getExecutionContext();
  if (!context) throw new StockReservationError("UNAUTHENTICATED");
  if (
    context.businessId !== businessId
    || context.locationId !== locationId
    || (!hasCapability(context.role, Capability.ADJUST_INVENTORY) && !hasCapability(context.role, Capability.PROCESS_SALES))
  ) {
    throw new StockReservationError("NOT_AUTHORIZED");
  }
  return context;
}

function normalizeReserveCommand(command: ReserveStockCommand): ReserveStockCommand & {
  readonly sourceNamespace: string;
  readonly sourceReference: string;
  readonly sourceLineReference: string | null;
} {
  const sourceNamespace = command.sourceNamespace.trim();
  const sourceReference = command.sourceReference.trim();
  const sourceLineReference = command.sourceLineReference === undefined || command.sourceLineReference === null
    ? null
    : command.sourceLineReference.trim();
  if (command.quantity <= BigInt(0) || sourceNamespace.length === 0 || sourceReference.length === 0
    || (sourceLineReference !== null && sourceLineReference.length === 0) || command.idempotencyKey.trim().length === 0) {
    throw new StockReservationError("VALIDATION_FAILED");
  }
  return { ...command, sourceNamespace, sourceReference, sourceLineReference };
}

function normalizeBundleCommand(command: ReserveBundleCommand): ReserveBundleCommand & {
  readonly sourceNamespace: string;
  readonly sourceReference: string;
  readonly sourceLineReference: string | null;
} {
  const sourceNamespace = command.sourceNamespace.trim();
  const sourceReference = command.sourceReference.trim();
  const sourceLineReference = command.sourceLineReference === undefined || command.sourceLineReference === null
    ? null
    : command.sourceLineReference.trim();
  if (command.quantity <= BigInt(0) || command.quantity > MAX_PERSISTED_QUANTITY
    || sourceNamespace.length === 0 || sourceReference.length === 0
    || (sourceLineReference !== null && sourceLineReference.length === 0)
    || command.idempotencyKey.trim().length === 0) {
    throw new StockReservationError("VALIDATION_FAILED");
  }
  return { ...command, sourceNamespace, sourceReference, sourceLineReference };
}

function validateLifecycleKey(idempotencyKey: string): void {
  if (idempotencyKey.trim().length === 0) throw new StockReservationError("VALIDATION_FAILED");
}

function reserveFingerprint(command: ReserveStockCommand): string {
  return JSON.stringify({
    businessId: command.businessId,
    locationId: command.locationId,
    productId: command.productId,
    quantity: command.quantity.toString(),
    sourceNamespace: command.sourceNamespace,
    sourceReference: command.sourceReference,
    sourceLineReference: command.sourceLineReference,
    operationNamespace: RESERVE_STOCK_OPERATION_NAMESPACE,
  });
}

function bundleFingerprint(command: ReserveBundleCommand): string {
  return JSON.stringify({
    businessId: command.businessId,
    locationId: command.locationId,
    bundleId: command.bundleId,
    quantity: command.quantity.toString(),
    sourceNamespace: command.sourceNamespace,
    sourceReference: command.sourceReference,
    sourceLineReference: command.sourceLineReference,
    operationNamespace: RESERVE_BUNDLE_OPERATION_NAMESPACE,
  });
}

function lifecycleFingerprint(command: ReleaseStockCommand | ConsumeStockCommand, operationNamespace: ReservationOperationNamespace): string {
  return JSON.stringify({
    businessId: command.businessId,
    locationId: command.locationId,
    reservationId: command.reservationId,
    operationNamespace,
  });
}

function sameReserveIdentity(record: StockReservationRecord, command: ReserveStockCommand): boolean {
  return record.businessId === command.businessId
    && record.locationId === command.locationId
    && record.productId === command.productId
    && record.quantity === command.quantity
    && record.sourceNamespace === command.sourceNamespace
    && record.sourceReference === command.sourceReference
    && record.sourceLineReference === command.sourceLineReference;
}

function rehydratePosition(state: InventoryPositionState): InventoryPosition {
  const result = InventoryPosition.rehydrate(state);
  if (!result.ok) throw new StockReservationError("INVALID_STATE");
  return result.value;
}

function toPositionRecord(id: InventoryPositionId, snapshot: InventoryPositionState & { readonly availableQuantity: bigint }): InventoryPositionRecord {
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

function createOutcome(
  reservation: StockReservationRecord,
  position: InventoryPositionState,
  operationNamespace: ReservationOperationNamespace,
  idempotencyKey: string,
  actorId: ActorId,
): StockReservationOutcome {
  return {
    kind: "STOCK_RESERVATION",
    businessId: reservation.businessId,
    locationId: reservation.locationId,
    productId: reservation.productId,
    reservationId: reservation.id,
    quantity: reservation.quantity.toString(),
    sourceNamespace: reservation.sourceNamespace,
    sourceReference: reservation.sourceReference,
    sourceLineReference: reservation.sourceLineReference,
    status: reservation.status,
    stockMovementId: reservation.consumedStockMovementId,
    operationNamespace,
    idempotencyKey,
    actorId,
    onHandQuantity: position.onHandQuantity.toString(),
    reservedQuantity: position.reservedQuantity.toString(),
    availableQuantity: (position.onHandQuantity - position.reservedQuantity).toString(),
  };
}

function bundleComponentOutcome(
  reservation: StockReservationRecord,
  position: InventoryPositionState,
  sourceLineReference: string,
): BundleReservationOutcome["componentReservations"][number] {
  return {
    reservationId: reservation.id,
    productId: reservation.productId,
    quantity: reservation.quantity.toString(),
    sourceLineReference,
    status: "ACTIVE",
    onHandQuantity: position.onHandQuantity.toString(),
    reservedQuantity: position.reservedQuantity.toString(),
    availableQuantity: (position.onHandQuantity - position.reservedQuantity).toString(),
  };
}

async function appendReservationEvent(
  inventory: StockReservationRepository,
  outcome: StockReservationOutcome,
  eventType: string,
): Promise<void> {
  const eventId = randomUUID() as OutboxEventId;
  await inventory.appendOutboxEvent({
    id: eventId,
    businessId: outcome.businessId as BusinessId,
    aggregateType: "STOCK_RESERVATION",
    aggregateId: outcome.reservationId,
    actorId: outcome.actorId as ActorId,
    operationNamespace: outcome.operationNamespace,
    idempotencyKey: outcome.idempotencyKey,
    eventType,
    payload: {
      eventId,
      businessId: outcome.businessId,
      locationId: outcome.locationId,
      productId: outcome.productId,
      reservationId: outcome.reservationId,
      quantity: outcome.quantity,
      sourceNamespace: outcome.sourceNamespace,
      sourceReference: outcome.sourceReference,
      sourceLineReference: outcome.sourceLineReference,
      status: outcome.status,
      stockMovementId: outcome.stockMovementId,
      resultingOnHand: outcome.onHandQuantity,
      resultingReserved: outcome.reservedQuantity,
      resultingAvailable: outcome.availableQuantity,
      actorId: outcome.actorId,
      operationNamespace: outcome.operationNamespace,
      idempotencyKey: outcome.idempotencyKey,
      occurredAt: new Date().toISOString(),
    },
  });
}

function decodeOutcome(record: IdempotencyRecord, requestFingerprint: string): StockReservationResult {
  if (record.requestFingerprint !== requestFingerprint) throw new StockReservationError("IDEMPOTENCY_CONFLICT");
  if (!isStockReservationOutcome(record.outcome)) throw new StockReservationError("INVALID_STATE");
  return mapOutcome(record.outcome);
}

function decodeBundleOutcome(record: IdempotencyRecord, requestFingerprint: string): ReserveBundleResult {
  if (record.requestFingerprint !== requestFingerprint) throw new StockReservationError("IDEMPOTENCY_CONFLICT");
  if (!isBundleReservationOutcome(record.outcome)) throw new StockReservationError("INVALID_STATE");
  return mapBundleOutcome(record.outcome);
}

function isStockReservationOutcome(value: unknown): value is StockReservationOutcome {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<StockReservationOutcome>;
  return candidate.kind === "STOCK_RESERVATION"
    && typeof candidate.businessId === "string"
    && typeof candidate.locationId === "string"
    && typeof candidate.productId === "string"
    && typeof candidate.reservationId === "string"
    && typeof candidate.quantity === "string"
    && typeof candidate.sourceNamespace === "string"
    && typeof candidate.sourceReference === "string"
    && (candidate.sourceLineReference === null || typeof candidate.sourceLineReference === "string")
    && (candidate.status === "ACTIVE" || candidate.status === "RELEASED" || candidate.status === "CONSUMED")
    && (candidate.stockMovementId === null || typeof candidate.stockMovementId === "string")
    && typeof candidate.operationNamespace === "string"
    && typeof candidate.idempotencyKey === "string"
    && typeof candidate.actorId === "string"
    && typeof candidate.onHandQuantity === "string"
    && typeof candidate.reservedQuantity === "string"
    && typeof candidate.availableQuantity === "string";
}

function isBundleReservationOutcome(value: unknown): value is BundleReservationOutcome {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<BundleReservationOutcome>;
  return candidate.kind === "BUNDLE_RESERVATION"
    && typeof candidate.businessId === "string"
    && typeof candidate.locationId === "string"
    && typeof candidate.bundleId === "string"
    && typeof candidate.quantity === "string"
    && typeof candidate.sourceNamespace === "string"
    && typeof candidate.sourceReference === "string"
    && (candidate.sourceLineReference === null || typeof candidate.sourceLineReference === "string")
    && Array.isArray(candidate.componentReservations)
    && candidate.componentReservations.every((component) => component
      && typeof component.reservationId === "string"
      && typeof component.productId === "string"
      && typeof component.quantity === "string"
      && typeof component.sourceLineReference === "string"
      && component.status === "ACTIVE"
      && typeof component.onHandQuantity === "string"
      && typeof component.reservedQuantity === "string"
      && typeof component.availableQuantity === "string")
    && candidate.operationNamespace === RESERVE_BUNDLE_OPERATION_NAMESPACE
    && typeof candidate.idempotencyKey === "string"
    && typeof candidate.actorId === "string";
}

function mapOutcome(outcome: StockReservationOutcome): StockReservationResult {
  return {
    businessId: outcome.businessId as BusinessId,
    locationId: outcome.locationId as LocationId,
    productId: outcome.productId as ProductId,
    reservationId: outcome.reservationId as StockReservationId,
    quantity: BigInt(outcome.quantity),
    sourceNamespace: outcome.sourceNamespace,
    sourceReference: outcome.sourceReference,
    sourceLineReference: outcome.sourceLineReference,
    status: outcome.status,
    stockMovementId: outcome.stockMovementId as StockMovementId | null,
    operationNamespace: outcome.operationNamespace,
    idempotencyKey: outcome.idempotencyKey,
    actorId: outcome.actorId as ActorId,
    onHandQuantity: BigInt(outcome.onHandQuantity),
    reservedQuantity: BigInt(outcome.reservedQuantity),
    availableQuantity: BigInt(outcome.availableQuantity),
  };
}

function mapBundleOutcome(outcome: BundleReservationOutcome): ReserveBundleResult {
  return {
    businessId: outcome.businessId as BusinessId,
    locationId: outcome.locationId as LocationId,
    bundleId: outcome.bundleId as BundleId,
    quantity: BigInt(outcome.quantity),
    sourceNamespace: outcome.sourceNamespace,
    sourceReference: outcome.sourceReference,
    sourceLineReference: outcome.sourceLineReference,
    componentReservations: outcome.componentReservations.map((component) => ({
      reservationId: component.reservationId as StockReservationId,
      productId: component.productId as ProductId,
      quantity: BigInt(component.quantity),
      sourceLineReference: component.sourceLineReference,
      status: "ACTIVE" as const,
      onHandQuantity: BigInt(component.onHandQuantity),
      reservedQuantity: BigInt(component.reservedQuantity),
      availableQuantity: BigInt(component.availableQuantity),
    })),
    operationNamespace: RESERVE_BUNDLE_OPERATION_NAMESPACE,
    idempotencyKey: outcome.idempotencyKey,
    actorId: outcome.actorId as ActorId,
  };
}

function mapReservationFailure(error: unknown): StockReservationError {
  if (error instanceof StockReservationError) return error;
  if (error instanceof InventoryRepositoryError) {
    if (error.code === "IDEMPOTENCY_CONFLICT") return new StockReservationError("IDEMPOTENCY_CONFLICT");
    if (error.code === "INVALID_STATE") return new StockReservationError("INVALID_STATE");
    if (error.code === "NOT_AUTHORIZED") return new StockReservationError("NOT_AUTHORIZED");
    return new StockReservationError("PERSISTENCE_FAILED");
  }
  if (error instanceof CatalogRepositoryError) {
    if (error.code === "NOT_AUTHORIZED") return new StockReservationError("NOT_AUTHORIZED");
    if (error.code === "INVALID_REFERENCE") return new StockReservationError("NOT_FOUND");
    return new StockReservationError("PERSISTENCE_FAILED");
  }
  return new StockReservationError("PERSISTENCE_FAILED");
}
