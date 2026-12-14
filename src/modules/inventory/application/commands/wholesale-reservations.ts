import { Capability, hasCapability } from "../../../organization";
import type { ProductId } from "../../../catalog";
import type { ExecutionContext } from "../../../../shared/primitives/execution-context";
import type { TransactionContext } from "../../../../shared/primitives/transaction";
import { isPostgresError } from "../../../../shared/infrastructure/database/postgres-error";
import {
  InventoryPosition,
  type InventoryPositionSnapshot,
  type InventoryPositionState,
} from "../../domain/inventory-position";
import type {
  InventoryPositionId,
  StockMovementId,
  StockReservationId,
} from "../../domain/identifiers";
import {
  InventoryRepositoryError,
  type InventoryPositionRecord,
} from "./receive-stock";
import type {
  StockReservationRecord,
  StockReservationRepository,
  StockReservationRepositoryFactory,
} from "./stock-reservations";

export const WHOLESALE_RESERVATION_SOURCE_NAMESPACE = "sales.wholesale-order" as const;
export const RESERVE_WHOLESALE_OPERATION_MARKER = "inventory.reserve-wholesale" as const;
export const FULFILL_WHOLESALE_OPERATION_MARKER = "inventory.fulfill-wholesale-reservation" as const;
export const RELEASE_WHOLESALE_OPERATION_MARKER = "inventory.release-wholesale-reservation" as const;

const MAX_PERSISTED_QUANTITY = BigInt("9223372036854775807");
const INTERNAL_OPERATION_SETTING = "request.inventory_internal_operation";

export interface WholesaleReservationDemand {
  readonly productId: ProductId;
  readonly quantity: bigint;
  readonly sourceLineReference: string;
}

export interface ReserveWholesaleStockCommand {
  readonly executionContext: ExecutionContext;
  readonly sourceNamespace: string;
  readonly sourceReference: string;
  readonly demands: readonly WholesaleReservationDemand[];
}

export interface FulfillWholesaleReservationsCommand {
  readonly executionContext: ExecutionContext;
  readonly sourceNamespace: string;
  readonly sourceReference: string;
  /** Sales owns idempotency; Inventory uses this only to make movement keys stable. */
  readonly operationNamespace: string;
  readonly idempotencyKey: string;
}

export interface ReleaseWholesaleReservationsCommand {
  readonly executionContext: ExecutionContext;
  readonly sourceNamespace: string;
  readonly sourceReference: string;
}

export interface WholesaleReservationCommitment {
  readonly reservationId: StockReservationId;
  readonly businessId: string;
  readonly locationId: string;
  readonly productId: ProductId;
  readonly quantity: bigint;
  readonly sourceNamespace: string;
  readonly sourceReference: string;
  readonly sourceLineReference: string | null;
  readonly status: "ACTIVE" | "RELEASED" | "CONSUMED";
  readonly stockMovementId: StockMovementId | null;
}

export type WholesaleInventoryCommerceWriterErrorCode =
  | "NOT_AUTHORIZED"
  | "VALIDATION_FAILED"
  | "INSUFFICIENT_AVAILABLE"
  | "INVALID_STATE"
  | "PERSISTENCE_FAILED";

export class WholesaleInventoryCommerceWriterError extends Error {
  constructor(
    readonly code: WholesaleInventoryCommerceWriterErrorCode,
    readonly transactionAborted = false,
  ) {
    super(`Wholesale Inventory writer failed: ${code}`);
    this.name = "WholesaleInventoryCommerceWriterError";
  }
}

/**
 * Inventory-owned reservation lifecycle for a caller-owned Sales transaction.
 * It never opens a transaction, claims Sales idempotency, or exposes a
 * persistence-provider handle to Sales.
 */
export interface WholesaleInventoryCommerceWriter {
  reserveWholesale(command: ReserveWholesaleStockCommand): Promise<readonly WholesaleReservationCommitment[]>;
  fulfillWholesaleReservations(command: FulfillWholesaleReservationsCommand): Promise<readonly WholesaleReservationCommitment[]>;
  releaseWholesaleReservations(command: ReleaseWholesaleReservationsCommand): Promise<readonly WholesaleReservationCommitment[]>;
}

export interface WholesaleInventoryCommerceWriterFactory {
  forTransaction(context: TransactionContext): WholesaleInventoryCommerceWriter;
}

export class TransactionBoundWholesaleInventoryCommerceWriterFactory implements WholesaleInventoryCommerceWriterFactory {
  constructor(private readonly repositories: StockReservationRepositoryFactory) {}

  forTransaction(context: TransactionContext): WholesaleInventoryCommerceWriter {
    return new TransactionBoundWholesaleInventoryCommerceWriter(
      context,
      this.repositories.forTransaction(context),
    );
  }
}

class TransactionBoundWholesaleInventoryCommerceWriter implements WholesaleInventoryCommerceWriter {
  constructor(
    private readonly transaction: TransactionContext,
    private readonly inventory: StockReservationRepository,
  ) {}

  async reserveWholesale(command: ReserveWholesaleStockCommand): Promise<readonly WholesaleReservationCommitment[]> {
    try {
      authorizeWholesale(command.executionContext);
      const normalized = normalizeReserveCommand(command);
      return await this.withOperationMarker(RESERVE_WHOLESALE_OPERATION_MARKER, async () => {
        const existing = await this.inventory.lockReservationsBySource({
          businessId: normalized.executionContext.businessId,
          sourceNamespace: normalized.sourceNamespace,
          sourceReference: normalized.sourceReference,
        });
        if (existing.length > 0) return verifyExistingReservations(existing, normalized);

        const aggregates = aggregateDemands(normalized.demands);
        const pending = [] as PendingPositionTransition[];
        for (const [productId, quantity] of aggregates) {
          const locked = await this.inventory.lockOrCreatePosition({
            businessId: normalized.executionContext.businessId,
            locationId: normalized.executionContext.locationId,
            productId,
            onHandQuantity: BigInt(0),
            reservedQuantity: BigInt(0),
          });
          const current = rehydratePosition(locked.state);
          const transitioned = current.reserve(quantity);
          if (!transitioned.ok) {
            if (transitioned.error.code === "INSUFFICIENT_AVAILABLE") {
              throw new WholesaleInventoryCommerceWriterError("INSUFFICIENT_AVAILABLE");
            }
            throw new WholesaleInventoryCommerceWriterError("INVALID_STATE");
          }
          pending.push({
            productId,
            inventoryPositionId: locked.id,
            before: current.snapshot,
            after: transitioned.value.snapshot,
          });
        }

        const commitments: WholesaleReservationCommitment[] = [];
        for (const demand of normalized.demands) {
          const position = pending.find((item) => item.productId === demand.productId);
          if (!position) throw new WholesaleInventoryCommerceWriterError("INVALID_STATE");
          const creation = await this.inventory.createReservation({
            businessId: normalized.executionContext.businessId,
            inventoryPositionId: position.inventoryPositionId,
            productId: demand.productId,
            locationId: normalized.executionContext.locationId,
            quantity: demand.quantity,
            sourceNamespace: normalized.sourceNamespace,
            sourceReference: normalized.sourceReference,
            sourceLineReference: demand.sourceLineReference,
            actorId: normalized.executionContext.actorId,
          });
          if (!creation.created) {
            throw new WholesaleInventoryCommerceWriterError("INVALID_STATE");
          }
          commitments.push(toCommitment(creation.record));
        }

        for (const item of pending) {
          await this.inventory.savePosition(toPositionRecord(item.inventoryPositionId, item.after));
        }
        return commitments;
      });
    } catch (error) {
      throw mapWriterError(error);
    }
  }

  async fulfillWholesaleReservations(
    command: FulfillWholesaleReservationsCommand,
  ): Promise<readonly WholesaleReservationCommitment[]> {
    try {
      authorizeWholesale(command.executionContext);
      const normalized = normalizeLifecycleCommand(command);
      return await this.withOperationMarker(FULFILL_WHOLESALE_OPERATION_MARKER, async () => {
        const reservations = await this.loadActiveReservations(normalized);
        const pending = await this.planConsumption(reservations, normalized.executionContext);
        for (const item of pending) {
          if (item.isFinalForProduct) {
            await this.inventory.savePosition(toPositionRecord(item.inventoryPositionId, item.after));
          }
        }

        const commitments: WholesaleReservationCommitment[] = [];
        for (const item of pending) {
          const stockMovementId = await this.inventory.appendStockMovement({
            businessId: normalized.executionContext.businessId,
            locationId: normalized.executionContext.locationId,
            productId: item.reservation.productId,
            inventoryPositionId: item.inventoryPositionId,
            quantityDelta: -item.reservation.quantity,
            onHandBefore: item.before.onHandQuantity,
            onHandAfter: item.after.onHandQuantity,
            reservedAfter: item.after.reservedQuantity,
            availableAfter: item.after.availableQuantity,
            movementType: "SALE_SHIPMENT",
            actorId: normalized.executionContext.actorId,
            operationNamespace: normalized.operationNamespace,
            idempotencyKey: `${normalized.idempotencyKey}:reservation:${item.reservation.id}`,
          });
          const consumed = await this.inventory.updateReservationStatus(
            normalized.executionContext.businessId,
            item.reservation.id,
            "CONSUMED",
            stockMovementId,
          );
          commitments.push(toCommitment(consumed));
        }
        return commitments;
      });
    } catch (error) {
      throw mapWriterError(error);
    }
  }

  async releaseWholesaleReservations(
    command: ReleaseWholesaleReservationsCommand,
  ): Promise<readonly WholesaleReservationCommitment[]> {
    try {
      authorizeWholesale(command.executionContext);
      const normalized = normalizeLifecycleCommand(command);
      return await this.withOperationMarker(RELEASE_WHOLESALE_OPERATION_MARKER, async () => {
        const reservations = await this.loadActiveReservations(normalized);
        const pending = await this.planRelease(reservations, normalized.executionContext);
        for (const item of pending) {
          if (item.isFinalForProduct) {
            await this.inventory.savePosition(toPositionRecord(item.inventoryPositionId, item.after));
          }
        }

        const commitments: WholesaleReservationCommitment[] = [];
        for (const item of pending) {
          const released = await this.inventory.updateReservationStatus(
            normalized.executionContext.businessId,
            item.reservation.id,
            "RELEASED",
            null,
          );
          commitments.push(toCommitment(released));
        }
        return commitments;
      });
    } catch (error) {
      throw mapWriterError(error);
    }
  }

  private async loadActiveReservations(command: LifecycleCommand): Promise<readonly StockReservationRecord[]> {
    const reservations = await this.inventory.lockReservationsBySource({
      businessId: command.executionContext.businessId,
      sourceNamespace: command.sourceNamespace,
      sourceReference: command.sourceReference,
    });
    if (reservations.length === 0) throw new WholesaleInventoryCommerceWriterError("INVALID_STATE");
    for (const reservation of reservations) {
      if (reservation.businessId !== command.executionContext.businessId
        || reservation.locationId !== command.executionContext.locationId
        || reservation.sourceNamespace !== command.sourceNamespace
        || reservation.sourceReference !== command.sourceReference) {
        throw new WholesaleInventoryCommerceWriterError("NOT_AUTHORIZED");
      }
      if (reservation.status !== "ACTIVE") throw new WholesaleInventoryCommerceWriterError("INVALID_STATE");
    }
    return reservations;
  }

  private async planConsumption(
    reservations: readonly StockReservationRecord[],
    context: ExecutionContext,
  ): Promise<readonly PendingReservationTransition[]> {
    const grouped = groupReservations(reservations);
    const pending: PendingReservationTransition[] = [];
    for (const [productId, productReservations] of grouped) {
      const locked = await this.inventory.lockOrCreatePosition({
        businessId: context.businessId,
        locationId: context.locationId,
        productId,
        onHandQuantity: BigInt(0),
        reservedQuantity: BigInt(0),
      });
      let current = rehydratePosition(locked.state);
      for (const reservation of productReservations) {
        const before = current.snapshot;
        const transitioned = current.consumeReserved(reservation.quantity);
        if (!transitioned.ok) throw new WholesaleInventoryCommerceWriterError("INVALID_STATE");
        current = transitioned.value;
        pending.push({
          reservation,
          inventoryPositionId: locked.id,
          before,
          after: current.snapshot,
          isFinalForProduct: reservation === productReservations[productReservations.length - 1],
        });
      }
    }
    return pending;
  }

  private async planRelease(
    reservations: readonly StockReservationRecord[],
    context: ExecutionContext,
  ): Promise<readonly PendingReservationTransition[]> {
    const grouped = groupReservations(reservations);
    const pending: PendingReservationTransition[] = [];
    for (const [productId, productReservations] of grouped) {
      const locked = await this.inventory.lockOrCreatePosition({
        businessId: context.businessId,
        locationId: context.locationId,
        productId,
        onHandQuantity: BigInt(0),
        reservedQuantity: BigInt(0),
      });
      let current = rehydratePosition(locked.state);
      for (const reservation of productReservations) {
        const before = current.snapshot;
        const transitioned = current.releaseReservation(reservation.quantity);
        if (!transitioned.ok) throw new WholesaleInventoryCommerceWriterError("INVALID_STATE");
        current = transitioned.value;
        pending.push({
          reservation,
          inventoryPositionId: locked.id,
          before,
          after: current.snapshot,
          isFinalForProduct: reservation === productReservations[productReservations.length - 1],
        });
      }
    }
    return pending;
  }

  private async withOperationMarker<T>(marker: string, work: () => Promise<T>): Promise<T> {
    const previous = await readOperationMarker(this.transaction);
    let markerSet = false;
    let transactionAborted = false;
    try {
      await this.transaction.query("select set_config($1, $2, true)", [INTERNAL_OPERATION_SETTING, marker]);
      markerSet = true;
      return await work();
    } catch (error) {
      if (error instanceof InventoryRepositoryError) transactionAborted = error.transactionAborted;
      else transactionAborted = isPostgresError(error);
      throw error;
    } finally {
      if (markerSet && !transactionAborted) {
        await this.transaction.query("select set_config($1, $2, true)", [
          INTERNAL_OPERATION_SETTING,
          previous ?? "",
        ]);
      }
    }
  }
}

interface NormalizedReserveCommand extends ReserveWholesaleStockCommand {
  readonly sourceNamespace: string;
  readonly sourceReference: string;
  readonly demands: readonly WholesaleReservationDemand[];
}

interface LifecycleCommand {
  readonly executionContext: ExecutionContext;
  readonly sourceNamespace: string;
  readonly sourceReference: string;
  readonly operationNamespace: string;
  readonly idempotencyKey: string;
}

interface PendingPositionTransition {
  readonly productId: ProductId;
  readonly inventoryPositionId: InventoryPositionId;
  readonly before: InventoryPositionSnapshot;
  readonly after: InventoryPositionSnapshot;
}

interface PendingReservationTransition {
  readonly reservation: StockReservationRecord;
  readonly inventoryPositionId: InventoryPositionId;
  readonly before: InventoryPositionSnapshot;
  readonly after: InventoryPositionSnapshot;
  readonly isFinalForProduct: boolean;
}

function authorizeWholesale(context: ExecutionContext): void {
  if (!hasCapability(context.role, Capability.MANAGE_WHOLESALE)) {
    throw new WholesaleInventoryCommerceWriterError("NOT_AUTHORIZED");
  }
}

function normalizeReserveCommand(command: ReserveWholesaleStockCommand): NormalizedReserveCommand {
  const sourceNamespace = command.sourceNamespace.trim();
  const sourceReference = command.sourceReference.trim();
  if (!sourceNamespace || !sourceReference || !Array.isArray(command.demands) || command.demands.length === 0) {
    throw new WholesaleInventoryCommerceWriterError("VALIDATION_FAILED");
  }
  const seenLineReferences = new Set<string>();
  const demands = command.demands.map((demand) => {
    const sourceLineReference = typeof demand.sourceLineReference === "string"
      ? demand.sourceLineReference.trim()
      : "";
    if (!sourceLineReference || seenLineReferences.has(sourceLineReference)
      || typeof demand.productId !== "string"
      || typeof demand.quantity !== "bigint"
      || demand.quantity <= BigInt(0)
      || demand.quantity > MAX_PERSISTED_QUANTITY) {
      throw new WholesaleInventoryCommerceWriterError("VALIDATION_FAILED");
    }
    seenLineReferences.add(sourceLineReference);
    return { ...demand, sourceLineReference };
  });
  return { ...command, sourceNamespace, sourceReference, demands };
}

function normalizeLifecycleCommand(
  command: FulfillWholesaleReservationsCommand | ReleaseWholesaleReservationsCommand,
): LifecycleCommand {
  const sourceNamespace = command.sourceNamespace.trim();
  const sourceReference = command.sourceReference.trim();
  const operationNamespace = "operationNamespace" in command ? command.operationNamespace.trim() : "";
  const idempotencyKey = "idempotencyKey" in command ? command.idempotencyKey.trim() : "";
  if (!sourceNamespace || !sourceReference
    || ("operationNamespace" in command && !operationNamespace)
    || ("idempotencyKey" in command && !idempotencyKey)) {
    throw new WholesaleInventoryCommerceWriterError("VALIDATION_FAILED");
  }
  return {
    executionContext: command.executionContext,
    sourceNamespace,
    sourceReference,
    operationNamespace,
    idempotencyKey,
  };
}

function aggregateDemands(demands: readonly WholesaleReservationDemand[]): readonly [ProductId, bigint][] {
  const aggregates = new Map<ProductId, bigint>();
  for (const demand of demands) {
    const next = (aggregates.get(demand.productId) ?? BigInt(0)) + demand.quantity;
    if (next > MAX_PERSISTED_QUANTITY) throw new WholesaleInventoryCommerceWriterError("VALIDATION_FAILED");
    aggregates.set(demand.productId, next);
  }
  return [...aggregates.entries()].sort(([left], [right]) => left.localeCompare(right));
}

function groupReservations(
  reservations: readonly StockReservationRecord[],
): readonly [ProductId, readonly StockReservationRecord[]][] {
  const groups = new Map<ProductId, StockReservationRecord[]>();
  for (const reservation of reservations) {
    const group = groups.get(reservation.productId) ?? [];
    group.push(reservation);
    groups.set(reservation.productId, group);
  }
  return [...groups.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([productId, group]) => [
      productId,
      [...group].sort((left, right) => {
        const leftLine = left.sourceLineReference ?? "";
        const rightLine = right.sourceLineReference ?? "";
        return leftLine.localeCompare(rightLine) || left.id.localeCompare(right.id);
      }),
    ]);
}

function verifyExistingReservations(
  existing: readonly StockReservationRecord[],
  command: NormalizedReserveCommand,
): readonly WholesaleReservationCommitment[] {
  if (existing.length !== command.demands.length) {
    throw new WholesaleInventoryCommerceWriterError("INVALID_STATE");
  }
  const expected = new Map(command.demands.map((demand) => [demand.sourceLineReference, demand]));
  return existing.map((reservation) => {
    const demand = expected.get(reservation.sourceLineReference ?? "");
    if (!demand || reservation.businessId !== command.executionContext.businessId
      || reservation.locationId !== command.executionContext.locationId
      || reservation.productId !== demand.productId
      || reservation.quantity !== demand.quantity
      || reservation.status !== "ACTIVE") {
      throw new WholesaleInventoryCommerceWriterError("INVALID_STATE");
    }
    return toCommitment(reservation);
  });
}

function rehydratePosition(state: InventoryPositionState): InventoryPosition {
  const result = InventoryPosition.rehydrate(state);
  if (!result.ok) throw new WholesaleInventoryCommerceWriterError("INVALID_STATE");
  return result.value;
}

function toPositionRecord(id: InventoryPositionId, snapshot: InventoryPositionSnapshot): InventoryPositionRecord {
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

function toCommitment(reservation: StockReservationRecord): WholesaleReservationCommitment {
  return {
    reservationId: reservation.id,
    businessId: reservation.businessId,
    locationId: reservation.locationId,
    productId: reservation.productId,
    quantity: reservation.quantity,
    sourceNamespace: reservation.sourceNamespace,
    sourceReference: reservation.sourceReference,
    sourceLineReference: reservation.sourceLineReference,
    status: reservation.status,
    stockMovementId: reservation.consumedStockMovementId,
  };
}

async function readOperationMarker(transaction: TransactionContext): Promise<string | null> {
  const rows = await transaction.query("select current_setting($1, true) as value", [INTERNAL_OPERATION_SETTING]);
  const value = rows[0]?.value;
  return typeof value === "string" && value.length > 0 ? value : null;
}

function mapWriterError(error: unknown): WholesaleInventoryCommerceWriterError {
  if (error instanceof WholesaleInventoryCommerceWriterError) return error;
  if (error instanceof InventoryRepositoryError) {
    if (error.code === "NOT_AUTHORIZED") {
      return new WholesaleInventoryCommerceWriterError("NOT_AUTHORIZED", error.transactionAborted);
    }
    if (error.code === "INVALID_STATE") {
      return new WholesaleInventoryCommerceWriterError("INVALID_STATE", error.transactionAborted);
    }
    return new WholesaleInventoryCommerceWriterError("PERSISTENCE_FAILED", error.transactionAborted);
  }
  return new WholesaleInventoryCommerceWriterError("PERSISTENCE_FAILED");
}
