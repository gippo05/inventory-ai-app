import { Capability, hasCapability } from "../../../organization";
import type { ProductId } from "../../../catalog";
import type { ExecutionContext } from "../../../../shared/primitives/execution-context";
import type { ActorId, BusinessId, LocationId } from "../../../../shared/primitives/identifiers";
import type { TransactionContext, TransactionManager } from "../../../../shared/primitives/transaction";
import type { InventoryPositionId, StockMovementId, StockReservationId } from "../../domain/identifiers";
import type { StockMovementType } from "../commands/receive-stock";
import type { StockReservationStatus } from "../commands/stock-reservations";

export interface InventoryPositionQueryView {
  readonly id: InventoryPositionId;
  readonly businessId: BusinessId;
  readonly productId: ProductId;
  readonly locationId: LocationId;
  readonly onHandQuantity: bigint;
  readonly reservedQuantity: bigint;
  readonly availableQuantity: bigint;
}

export interface StockMovementQueryView {
  readonly id: StockMovementId;
  readonly inventoryPositionId: InventoryPositionId;
  readonly businessId: BusinessId;
  readonly productId: ProductId;
  readonly locationId: LocationId;
  readonly movementType: StockMovementType;
  readonly quantityDelta: bigint;
  readonly onHandBefore: bigint;
  readonly onHandAfter: bigint;
  readonly reservedAfter: bigint;
  readonly availableAfter: bigint;
  readonly actorId: ActorId;
  readonly operationNamespace: string;
  readonly idempotencyKey: string;
  readonly occurredAt: Date;
}

export interface StockReservationQueryView {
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
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface InventorySnapshot {
  readonly locationLabel: string;
  readonly positions: readonly InventoryPositionQueryView[];
  readonly movements: readonly StockMovementQueryView[];
  readonly reservations: readonly StockReservationQueryView[];
}

export interface InventoryQueryRepository {
  getLocationLabel(businessId: BusinessId, locationId: LocationId): Promise<string>;
  listPositions(businessId: BusinessId, locationId: LocationId): Promise<readonly InventoryPositionQueryView[]>;
  listMovements(businessId: BusinessId, locationId: LocationId, limit: number): Promise<readonly StockMovementQueryView[]>;
  listReservations(businessId: BusinessId, locationId: LocationId, limit: number): Promise<readonly StockReservationQueryView[]>;
}

export interface InventoryQueryRepositoryFactory {
  forTransaction(context: TransactionContext): InventoryQueryRepository;
}

export type InventoryQueryErrorCode = "UNAUTHENTICATED" | "NOT_AUTHORIZED" | "VALIDATION_FAILED" | "PERSISTENCE_FAILED";

export class InventoryQueryError extends Error {
  constructor(readonly code: InventoryQueryErrorCode) {
    super(`Inventory query failed: ${code}`);
    this.name = "InventoryQueryError";
  }
}

export interface InventoryQueryExecutionContextProvider {
  getExecutionContext(): Promise<ExecutionContext | null>;
}

export class InventoryQueryService {
  constructor(
    private readonly contexts: InventoryQueryExecutionContextProvider,
    private readonly transactions: TransactionManager,
    private readonly repositories: InventoryQueryRepositoryFactory,
  ) {}

  snapshot(
    businessId: BusinessId,
    locationId: LocationId,
    limit = 50,
  ): Promise<InventorySnapshot> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      return Promise.reject(new InventoryQueryError("VALIDATION_FAILED"));
    }
    return this.query(businessId, locationId, (repository, context) => {
      const locationLabel = repository.getLocationLabel(businessId, locationId);
      const positions = repository.listPositions(businessId, locationId);
      if (context.role === "CASHIER") {
        return Promise.all([locationLabel, positions]).then(([resolvedLocationLabel, resolvedPositions]) => ({
          locationLabel: resolvedLocationLabel,
          positions: resolvedPositions,
          movements: [],
          reservations: [],
        }));
      }
      return Promise.all([
        locationLabel,
        positions,
        repository.listMovements(businessId, locationId, limit),
        repository.listReservations(businessId, locationId, limit),
      ]).then(([resolvedLocationLabel, resolvedPositions, movements, reservations]) => ({
        locationLabel: resolvedLocationLabel,
        positions: resolvedPositions,
        movements,
        reservations,
      }));
    });
  }

  private async query<T>(
    businessId: BusinessId,
    locationId: LocationId,
    work: (repository: InventoryQueryRepository, context: ExecutionContext) => Promise<T>,
  ): Promise<T> {
    const context = await this.contexts.getExecutionContext();
    if (!context) throw new InventoryQueryError("UNAUTHENTICATED");
    if (
      context.businessId !== businessId
      || context.locationId !== locationId
      || !hasCapability(context.role, Capability.READ_INVENTORY)
    ) {
      throw new InventoryQueryError("NOT_AUTHORIZED");
    }
    try {
      return await this.transactions.withinActorTransaction(context.actorId, (transaction) =>
        work(this.repositories.forTransaction(transaction), context));
    } catch (error) {
      if (error instanceof InventoryQueryError) throw error;
      throw new InventoryQueryError("PERSISTENCE_FAILED");
    }
  }
}
