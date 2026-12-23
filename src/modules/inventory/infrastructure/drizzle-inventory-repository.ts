import { TransactionScopeError, type TransactionContext } from "../../../shared/primitives/transaction";
import { postgresErrorCode } from "../../../shared/infrastructure/database/postgres-error";
import {
  InventoryRepositoryError,
  type AppendOutboxEventInput,
  type AppendStockMovementInput,
  type ClaimIdempotencyInput,
  type IdempotencyClaim,
  type InventoryPositionRecord,
  type InventoryRepository,
} from "../application/commands/receive-stock";
import type {
  CreateReservationInput,
  FindReservationBySourceInput,
  ReservationCreation,
  StockReservationRecord,
  StockReservationStatus,
} from "../application/commands/stock-reservations";
import type {
  InventoryPositionQueryView,
  InventoryQueryRepository,
  StockMovementQueryView,
  StockReservationQueryView,
} from "../application/queries/inventory-queries";
import {
  asInventoryPositionId,
  asStockMovementId,
  asStockReservationId,
  type StockMovementId,
  type StockReservationId,
} from "../domain/identifiers";
import type { InventoryPositionState } from "../domain/inventory-position";

/** Repository methods are all bound to the caller-owned actor transaction. */
export class DrizzleInventoryRepository implements InventoryRepository, InventoryQueryRepository {
  constructor(private readonly transaction: TransactionContext) {}

  async claimIdempotency(input: ClaimIdempotencyInput): Promise<IdempotencyClaim> {
    try {
      const inserted = await this.transaction.query(
        `insert into public.idempotency_records (
           business_id, operation_namespace, idempotency_key,
           request_fingerprint, actor_id
         ) values ($1::uuid, $2, $3, $4, $5::uuid)
         on conflict (business_id, operation_namespace, idempotency_key) do nothing
         returning id`,
        [input.businessId, input.operationNamespace, input.idempotencyKey, input.requestFingerprint, input.actorId],
      );
      if (inserted.length === 1) {
        return { kind: "CLAIMED", recordId: asString(inserted[0], "id") };
      }

      const existing = await this.transaction.query(
        `select id, request_fingerprint, outcome
           from public.idempotency_records
          where business_id = $1::uuid
            and operation_namespace = $2
            and idempotency_key = $3
          for update`,
        [input.businessId, input.operationNamespace, input.idempotencyKey],
      );
      const row = existing[0];
      if (!row) throw new InventoryRepositoryError("PERSISTENCE_FAILED");
      const requestFingerprint = asString(row, "request_fingerprint");
      if (requestFingerprint !== input.requestFingerprint) {
        throw new InventoryRepositoryError("IDEMPOTENCY_CONFLICT");
      }
      if (row.outcome === null || row.outcome === undefined) {
        throw new InventoryRepositoryError("INVALID_STATE");
      }
      return {
        kind: "COMMITTED",
        record: {
          id: asString(row, "id"),
          requestFingerprint,
          outcome: row.outcome,
        },
      };
    } catch (error) {
      mapDatabaseError(error);
    }
  }

  async completeIdempotency(recordId: string, outcome: unknown): Promise<void> {
    try {
      const rows = await this.transaction.query(
        `update public.idempotency_records
            set outcome = $2::jsonb,
                committed_at = now()
          where id = $1::uuid
          returning id`,
        [recordId, JSON.stringify(outcome)],
      );
      if (rows.length !== 1) throw new InventoryRepositoryError("PERSISTENCE_FAILED");
    } catch (error) {
      mapDatabaseError(error);
    }
  }

  async lockOrCreatePosition(state: InventoryPositionState): Promise<InventoryPositionRecord> {
    try {
      await this.transaction.query(
        `insert into public.inventory_positions (
           business_id, product_id, location_id, on_hand_quantity, reserved_quantity
         ) values ($1::uuid, $2::uuid, $3::uuid, 0, 0)
         on conflict (business_id, product_id, location_id) do nothing`,
        [state.businessId, state.productId, state.locationId],
      );
      const rows = await this.transaction.query(
        `select id, business_id, product_id, location_id, on_hand_quantity, reserved_quantity
           from public.inventory_positions
          where business_id = $1::uuid
            and product_id = $2::uuid
            and location_id = $3::uuid
          for update`,
        [state.businessId, state.productId, state.locationId],
      );
      const row = rows[0];
      if (!row) throw new InventoryRepositoryError("PERSISTENCE_FAILED");
      return {
        id: asInventoryPositionId(asString(row, "id")),
        state: {
          businessId: asString(row, "business_id") as InventoryPositionState["businessId"],
          productId: asString(row, "product_id") as InventoryPositionState["productId"],
          locationId: asString(row, "location_id") as InventoryPositionState["locationId"],
          onHandQuantity: asBigInt(row, "on_hand_quantity"),
          reservedQuantity: asBigInt(row, "reserved_quantity"),
        },
      };
    } catch (error) {
      mapDatabaseError(error);
    }
  }

  async savePosition(position: InventoryPositionRecord): Promise<void> {
    try {
      const rows = await this.transaction.query(
        `update public.inventory_positions
            set on_hand_quantity = $3::bigint,
                reserved_quantity = $4::bigint,
                updated_at = now()
          where id = $1::uuid
            and business_id = $2::uuid
          returning id`,
        [position.id, position.state.businessId, position.state.onHandQuantity, position.state.reservedQuantity],
      );
      if (rows.length !== 1) throw new InventoryRepositoryError("PERSISTENCE_FAILED");
    } catch (error) {
      mapDatabaseError(error);
    }
  }

  async listPositions(businessId: InventoryPositionQueryView["businessId"], locationId: InventoryPositionQueryView["locationId"]): Promise<readonly InventoryPositionQueryView[]> {
    try {
      const rows = await this.transaction.query(
        `select id, business_id, product_id, location_id, on_hand_quantity, reserved_quantity
           from public.inventory_positions
          where business_id = $1::uuid and location_id = $2::uuid
          order by product_id, id`,
        [businessId, locationId],
      );
      return rows.map((row) => ({
        id: asInventoryPositionId(asString(row, "id")),
        businessId: asString(row, "business_id") as InventoryPositionQueryView["businessId"],
        productId: asString(row, "product_id") as InventoryPositionQueryView["productId"],
        locationId: asString(row, "location_id") as InventoryPositionQueryView["locationId"],
        onHandQuantity: asBigInt(row, "on_hand_quantity"),
        reservedQuantity: asBigInt(row, "reserved_quantity"),
        availableQuantity: asBigInt(row, "on_hand_quantity") - asBigInt(row, "reserved_quantity"),
      }));
    } catch (error) {
      mapDatabaseError(error);
    }
  }

  async getLocationLabel(businessId: string, locationId: string): Promise<string> {
    try {
      const rows = await this.transaction.query(
        `select name
           from public.locations
          where business_id = $1::uuid
            and id = $2::uuid
            and is_active = true`,
        [businessId, locationId],
      );
      const name = rows[0]?.name;
      if (typeof name !== "string" || name.trim().length === 0) throw new InventoryRepositoryError("INVALID_STATE");
      return name;
    } catch (error) {
      mapDatabaseError(error);
    }
  }

  async listMovements(
    businessId: StockMovementQueryView["businessId"],
    locationId: StockMovementQueryView["locationId"],
    limit: number,
  ): Promise<readonly StockMovementQueryView[]> {
    try {
      const rows = await this.transaction.query(
        `select id, inventory_position_id, business_id, product_id, location_id,
                movement_type, quantity_delta, on_hand_before, on_hand_after,
                reserved_after, available_after, actor_id, operation_namespace,
                idempotency_key, occurred_at
           from public.stock_movements
          where business_id = $1::uuid and location_id = $2::uuid
          order by occurred_at desc, id desc
          limit $3::int`,
        [businessId, locationId, limit],
      );
      return rows.map((row) => ({
        id: asStockMovementId(asString(row, "id")),
        inventoryPositionId: asInventoryPositionId(asString(row, "inventory_position_id")),
        businessId: asString(row, "business_id") as StockMovementQueryView["businessId"],
        productId: asString(row, "product_id") as StockMovementQueryView["productId"],
        locationId: asString(row, "location_id") as StockMovementQueryView["locationId"],
        movementType: asMovementType(asString(row, "movement_type")),
        quantityDelta: asBigInt(row, "quantity_delta"),
        onHandBefore: asBigInt(row, "on_hand_before"),
        onHandAfter: asBigInt(row, "on_hand_after"),
        reservedAfter: asBigInt(row, "reserved_after"),
        availableAfter: asBigInt(row, "available_after"),
        actorId: asString(row, "actor_id") as StockMovementQueryView["actorId"],
        operationNamespace: asString(row, "operation_namespace"),
        idempotencyKey: asString(row, "idempotency_key"),
        occurredAt: asDate(row, "occurred_at"),
      }));
    } catch (error) {
      mapDatabaseError(error);
    }
  }

  async listReservations(
    businessId: StockReservationQueryView["businessId"],
    locationId: StockReservationQueryView["locationId"],
    limit: number,
  ): Promise<readonly StockReservationQueryView[]> {
    try {
      const rows = await this.transaction.query(
        `select id, business_id, inventory_position_id, product_id, location_id,
                quantity, source_namespace, source_reference, source_line_reference,
                status, consumed_stock_movement_id, actor_id, created_at, updated_at
           from public.stock_reservations
          where business_id = $1::uuid and location_id = $2::uuid
          order by created_at desc, id desc
          limit $3::int`,
        [businessId, locationId, limit],
      );
      return rows.map((row) => ({
        id: asStockReservationId(asString(row, "id")),
        businessId: asString(row, "business_id") as StockReservationQueryView["businessId"],
        inventoryPositionId: asInventoryPositionId(asString(row, "inventory_position_id")),
        productId: asString(row, "product_id") as StockReservationQueryView["productId"],
        locationId: asString(row, "location_id") as StockReservationQueryView["locationId"],
        quantity: asBigInt(row, "quantity"),
        sourceNamespace: asString(row, "source_namespace"),
        sourceReference: asString(row, "source_reference"),
        sourceLineReference: asNullableString(row, "source_line_reference"),
        status: asReservationStatus(asString(row, "status")),
        consumedStockMovementId: asNullableString(row, "consumed_stock_movement_id") as StockReservationQueryView["consumedStockMovementId"],
        actorId: asString(row, "actor_id") as StockReservationQueryView["actorId"],
        createdAt: asDate(row, "created_at"),
        updatedAt: asDate(row, "updated_at"),
      }));
    } catch (error) {
      mapDatabaseError(error);
    }
  }

  async findReservationBySource(input: FindReservationBySourceInput): Promise<StockReservationRecord | null> {
    try {
      const rows = await this.transaction.query(
        `select id, business_id, inventory_position_id, product_id, location_id,
                quantity, source_namespace, source_reference, source_line_reference,
                status, consumed_stock_movement_id, actor_id
           from public.stock_reservations
          where business_id = $1::uuid
            and source_namespace = $2
            and source_reference = $3
            and source_line_reference is not distinct from $4
          for update`,
        [input.businessId, input.sourceNamespace, input.sourceReference, input.sourceLineReference],
      );
      return rows[0] ? mapReservation(rows[0]) : null;
    } catch (error) {
      mapDatabaseError(error);
    }
  }

  async lockReservationsBySource(input: {
    readonly businessId: string;
    readonly sourceNamespace: string;
    readonly sourceReference: string;
  }): Promise<readonly StockReservationRecord[]> {
    try {
      const rows = await this.transaction.query(
        `select id, business_id, inventory_position_id, product_id, location_id,
                quantity, source_namespace, source_reference, source_line_reference,
                status, consumed_stock_movement_id, actor_id
           from public.stock_reservations
          where business_id = $1::uuid
            and source_namespace = $2
            and source_reference = $3
          order by product_id, source_line_reference nulls first, id
          for update`,
        [input.businessId, input.sourceNamespace, input.sourceReference],
      );
      return rows.map((row) => mapReservation(row));
    } catch (error) {
      mapDatabaseError(error);
    }
  }

  async createReservation(input: CreateReservationInput): Promise<ReservationCreation> {
    try {
      const rows = await this.transaction.query(
        `insert into public.stock_reservations (
           business_id, inventory_position_id, product_id, location_id, quantity,
           source_namespace, source_reference, source_line_reference, actor_id
         ) values ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::bigint, $6, $7, $8, $9::uuid)
         on conflict do nothing
         returning id, business_id, inventory_position_id, product_id, location_id,
                   quantity, source_namespace, source_reference, source_line_reference,
                   status, consumed_stock_movement_id, actor_id`,
        [
          input.businessId,
          input.inventoryPositionId,
          input.productId,
          input.locationId,
          input.quantity,
          input.sourceNamespace,
          input.sourceReference,
          input.sourceLineReference,
          input.actorId,
        ],
      );
      if (rows[0]) return { created: true, record: mapReservation(rows[0]) };
      const existing = await this.findReservationBySource(input);
      if (!existing) throw new InventoryRepositoryError("PERSISTENCE_FAILED");
      return { created: false, record: existing };
    } catch (error) {
      mapDatabaseError(error);
    }
  }

  async lockReservation(businessId: string, reservationId: StockReservationId): Promise<StockReservationRecord | null> {
    try {
      const rows = await this.transaction.query(
        `select id, business_id, inventory_position_id, product_id, location_id,
                quantity, source_namespace, source_reference, source_line_reference,
                status, consumed_stock_movement_id, actor_id
           from public.stock_reservations
          where business_id = $1::uuid and id = $2::uuid
          for update`,
        [businessId, reservationId],
      );
      return rows[0] ? mapReservation(rows[0]) : null;
    } catch (error) {
      mapDatabaseError(error);
    }
  }

  async updateReservationStatus(
    businessId: string,
    reservationId: StockReservationId,
    status: StockReservationStatus,
    consumedStockMovementId: StockMovementId | null,
  ): Promise<StockReservationRecord> {
    try {
      const rows = await this.transaction.query(
        `update public.stock_reservations
            set status = $3::public.stock_reservation_status,
                consumed_stock_movement_id = $4::uuid,
                updated_at = now()
          where business_id = $1::uuid and id = $2::uuid and status = 'ACTIVE'
          returning id, business_id, inventory_position_id, product_id, location_id,
                    quantity, source_namespace, source_reference, source_line_reference,
                    status, consumed_stock_movement_id, actor_id`,
        [businessId, reservationId, status, consumedStockMovementId],
      );
      const row = rows[0];
      if (!row) throw new InventoryRepositoryError("INVALID_STATE");
      return mapReservation(row);
    } catch (error) {
      mapDatabaseError(error);
    }
  }

  async appendStockMovement(input: AppendStockMovementInput): Promise<StockMovementId> {
    try {
      const rows = await this.transaction.query(
        `insert into public.stock_movements (
           business_id, inventory_position_id, product_id, location_id,
           movement_type, quantity_delta, on_hand_before, on_hand_after,
           reserved_after, available_after, actor_id, operation_namespace,
           idempotency_key, source_return_id, source_return_item_id,
           source_order_id, source_order_item_id, historical_bundle_source
         ) values (
           $1::uuid, $2::uuid, $3::uuid, $4::uuid,
           $5::public.stock_movement_type, $6::bigint, $7::bigint,
           $8::bigint, $9::bigint, $10::bigint, $11::uuid, $12, $13,
           $14::uuid, $15::uuid, $16::uuid, $17::uuid, $18
         ) returning id`,
        [
          input.businessId,
          input.inventoryPositionId,
          input.productId,
          input.locationId,
          input.movementType,
          input.quantityDelta,
          input.onHandBefore,
          input.onHandAfter,
          input.reservedAfter,
          input.availableAfter,
          input.actorId,
          input.operationNamespace,
          input.idempotencyKey,
          input.sourceReturnId ?? null,
          input.sourceReturnItemId ?? null,
          input.sourceOrderId ?? null,
          input.sourceOrderItemId ?? null,
          input.historicalBundleSource ?? null,
        ],
      );
      const row = rows[0];
      if (!row) throw new InventoryRepositoryError("PERSISTENCE_FAILED");
      return asStockMovementId(asString(row, "id"));
    } catch (error) {
      mapDatabaseError(error);
    }
  }

  async appendOutboxEvent(input: AppendOutboxEventInput): Promise<void> {
    try {
      await this.transaction.query(
        `insert into public.outbox_events (
           id, business_id, aggregate_type, aggregate_id, event_type,
           payload, actor_id, operation_namespace, idempotency_key
         ) values (
           $1::uuid, $2::uuid, $3, $4::uuid, $5,
           $6::jsonb, $7::uuid, $8, $9
         )`,
        [
          input.id,
          input.businessId,
          input.aggregateType,
          input.aggregateId,
          input.eventType,
          JSON.stringify(input.payload),
          input.actorId,
          input.operationNamespace,
          input.idempotencyKey,
        ],
      );
    } catch (error) {
      mapDatabaseError(error);
    }
  }
}

export class DrizzleInventoryRepositoryFactory {
  forTransaction(transaction: TransactionContext): DrizzleInventoryRepository {
    return new DrizzleInventoryRepository(transaction);
  }
}

function asString(row: Record<string, unknown> | undefined, column: string): string {
  const value = row?.[column];
  if (typeof value !== "string") throw new InventoryRepositoryError("INVALID_STATE");
  return value;
}

function asBigInt(row: Record<string, unknown>, column: string): bigint {
  const value = row[column];
  if (typeof value === "bigint") return value;
  if (typeof value === "string" || typeof value === "number") return BigInt(value);
  throw new InventoryRepositoryError("INVALID_STATE");
}

function asDate(row: Record<string, unknown>, column: string): Date {
  const value = row[column];
  if (value instanceof Date && !Number.isNaN(value.valueOf())) return value;
  if (typeof value === "string") {
    const date = new Date(value);
    if (!Number.isNaN(date.valueOf())) return date;
  }
  throw new InventoryRepositoryError("INVALID_STATE");
}

function asMovementType(value: string): StockMovementQueryView["movementType"] {
  if (value === "STOCK_RECEIVED" || value === "ADJUSTMENT_GAIN" || value === "ADJUSTMENT_LOSS"
    || value === "DAMAGE" || value === "SALE_SHIPMENT" || value === "SALE_FULFILLMENT"
    || value === "RETURN_RESTOCK") return value;
  throw new InventoryRepositoryError("INVALID_STATE");
}

function asReservationStatus(value: string): StockReservationQueryView["status"] {
  if (value === "ACTIVE" || value === "RELEASED" || value === "CONSUMED") return value;
  throw new InventoryRepositoryError("INVALID_STATE");
}

function mapReservation(row: Record<string, unknown>): StockReservationRecord {
  const status = asString(row, "status");
  if (status !== "ACTIVE" && status !== "RELEASED" && status !== "CONSUMED") {
    throw new InventoryRepositoryError("INVALID_STATE");
  }
  return {
    id: asStockReservationId(asString(row, "id")),
    businessId: asString(row, "business_id") as StockReservationRecord["businessId"],
    inventoryPositionId: asInventoryPositionId(asString(row, "inventory_position_id")),
    productId: asString(row, "product_id") as StockReservationRecord["productId"],
    locationId: asString(row, "location_id") as StockReservationRecord["locationId"],
    quantity: asBigInt(row, "quantity"),
    sourceNamespace: asString(row, "source_namespace"),
    sourceReference: asString(row, "source_reference"),
    sourceLineReference: asNullableString(row, "source_line_reference"),
    status,
    consumedStockMovementId: asNullableString(row, "consumed_stock_movement_id") as StockMovementId | null,
    actorId: asString(row, "actor_id") as StockReservationRecord["actorId"],
  };
}

function asNullableString(row: Record<string, unknown>, column: string): string | null {
  const value = row[column];
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") throw new InventoryRepositoryError("INVALID_STATE");
  return value;
}

function mapDatabaseError(error: unknown): never {
  if (error instanceof InventoryRepositoryError) throw error;
  if (error instanceof TransactionScopeError) throw error;
  const code = postgresErrorCode(error) ?? "";
  if (code === "42501") throw new InventoryRepositoryError("NOT_AUTHORIZED", true, { cause: error });
  if (code === "23514" || code === "22P02") throw new InventoryRepositoryError("INVALID_STATE", true, { cause: error });
  throw new InventoryRepositoryError("PERSISTENCE_FAILED", true, { cause: error });
}
