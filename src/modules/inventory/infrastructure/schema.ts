import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  index,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

/** Infrastructure mirrors for the authoritative Sprint 2 ReceiveStock migration. */
export const stockMovementType = pgEnum("stock_movement_type", ["STOCK_RECEIVED", "ADJUSTMENT_GAIN", "ADJUSTMENT_LOSS", "DAMAGE", "SALE_SHIPMENT", "SALE_FULFILLMENT", "RETURN_RESTOCK"]);
export const stockReservationStatus = pgEnum("stock_reservation_status", ["ACTIVE", "RELEASED", "CONSUMED"]);

export const inventoryPositions = pgTable("inventory_positions", {
  id: uuid("id").primaryKey().defaultRandom(),
  businessId: uuid("business_id").notNull(),
  productId: uuid("product_id").notNull(),
  locationId: uuid("location_id").notNull(),
  onHandQuantity: bigint("on_hand_quantity", { mode: "bigint" }).notNull().default(BigInt(0)),
  reservedQuantity: bigint("reserved_quantity", { mode: "bigint" }).notNull().default(BigInt(0)),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  idBusinessKey: unique("inventory_positions_id_business_key").on(table.id, table.businessId),
  businessProductLocationKey: unique("inventory_positions_business_product_location_key")
    .on(table.businessId, table.productId, table.locationId),
  businessIdIdx: index("inventory_positions_business_id_idx").on(table.businessId),
  productLocationIdx: index("inventory_positions_product_location_idx").on(table.productId, table.locationId),
  nonnegativeOnHand: check("inventory_positions_on_hand_nonnegative", sql`${table.onHandQuantity} >= 0`),
  nonnegativeReserved: check("inventory_positions_reserved_nonnegative", sql`${table.reservedQuantity} >= 0`),
  reservedWithinOnHand: check("inventory_positions_reserved_within_on_hand", sql`${table.reservedQuantity} <= ${table.onHandQuantity}`),
}));

export const stockMovements = pgTable("stock_movements", {
  id: uuid("id").primaryKey().defaultRandom(),
  businessId: uuid("business_id").notNull(),
  inventoryPositionId: uuid("inventory_position_id").notNull(),
  productId: uuid("product_id").notNull(),
  locationId: uuid("location_id").notNull(),
  movementType: stockMovementType("movement_type").notNull(),
  sourceReturnId: uuid("source_return_id"),
  sourceReturnItemId: uuid("source_return_item_id"),
  sourceOrderId: uuid("source_order_id"),
  sourceOrderItemId: uuid("source_order_item_id"),
  historicalBundleSource: text("historical_bundle_source"),
  quantityDelta: bigint("quantity_delta", { mode: "bigint" }).notNull(),
  onHandBefore: bigint("on_hand_before", { mode: "bigint" }).notNull(),
  onHandAfter: bigint("on_hand_after", { mode: "bigint" }).notNull(),
  reservedAfter: bigint("reserved_after", { mode: "bigint" }).notNull(),
  availableAfter: bigint("available_after", { mode: "bigint" }).notNull(),
  actorId: uuid("actor_id").notNull(),
  operationNamespace: text("operation_namespace").notNull(),
  idempotencyKey: text("idempotency_key").notNull(),
  occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  businessTimeIdx: index("stock_movements_business_time_idx").on(table.businessId, table.occurredAt, table.id),
  positionTimeIdx: index("stock_movements_position_time_idx").on(table.inventoryPositionId, table.occurredAt, table.id),
  operationKey: unique("stock_movements_operation_key").on(table.businessId, table.operationNamespace, table.idempotencyKey),
  nonzeroDelta: check("stock_movements_nonzero_delta", sql`${table.quantityDelta} <> 0`),
  nonnegativeOnHandBefore: check("stock_movements_on_hand_before_nonnegative", sql`${table.onHandBefore} >= 0`),
  nonnegativeOnHandAfter: check("stock_movements_on_hand_after_nonnegative", sql`${table.onHandAfter} >= 0`),
  nonnegativeReservedAfter: check("stock_movements_reserved_after_nonnegative", sql`${table.reservedAfter} >= 0`),
  reservedAfterWithinOnHand: check("stock_movements_reserved_after_within_on_hand", sql`${table.reservedAfter} <= ${table.onHandAfter}`),
  nonnegativeAvailableAfter: check("stock_movements_available_after_nonnegative", sql`${table.availableAfter} >= 0`),
}));

export const idempotencyRecords = pgTable("idempotency_records", {
  id: uuid("id").primaryKey().defaultRandom(),
  businessId: uuid("business_id").notNull(),
  operationNamespace: text("operation_namespace").notNull(),
  idempotencyKey: text("idempotency_key").notNull(),
  requestFingerprint: text("request_fingerprint").notNull(),
  outcome: jsonb("outcome"),
  actorId: uuid("actor_id").notNull(),
  committedAt: timestamp("committed_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  identityKey: unique("idempotency_records_business_operation_key").on(table.businessId, table.operationNamespace, table.idempotencyKey),
  businessIdIdx: index("idempotency_records_business_id_idx").on(table.businessId),
  nonblankNamespace: check("idempotency_records_namespace_nonblank", sql`length(btrim(${table.operationNamespace})) > 0`),
  nonblankKey: check("idempotency_records_key_nonblank", sql`length(btrim(${table.idempotencyKey})) > 0`),
}));

export const outboxEvents = pgTable("outbox_events", {
  id: uuid("id").primaryKey(),
  businessId: uuid("business_id").notNull(),
  aggregateType: text("aggregate_type").notNull(),
  aggregateId: uuid("aggregate_id").notNull(),
  eventType: text("event_type").notNull(),
  payload: jsonb("payload").notNull(),
  actorId: uuid("actor_id").notNull(),
  operationNamespace: text("operation_namespace").notNull(),
  idempotencyKey: text("idempotency_key").notNull(),
  occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  businessTimeIdx: index("outbox_events_business_time_idx").on(table.businessId, table.occurredAt, table.id),
  operationEventKey: unique("outbox_events_operation_event_key").on(table.businessId, table.operationNamespace, table.idempotencyKey, table.eventType),
}));

export const stockReservations = pgTable("stock_reservations", {
  id: uuid("id").primaryKey().defaultRandom(),
  businessId: uuid("business_id").notNull(),
  inventoryPositionId: uuid("inventory_position_id").notNull(),
  productId: uuid("product_id").notNull(),
  locationId: uuid("location_id").notNull(),
  quantity: bigint("quantity", { mode: "bigint" }).notNull(),
  sourceNamespace: text("source_namespace").notNull(),
  sourceReference: text("source_reference").notNull(),
  sourceLineReference: text("source_line_reference"),
  status: stockReservationStatus("status").notNull().default("ACTIVE"),
  consumedStockMovementId: uuid("consumed_stock_movement_id"),
  actorId: uuid("actor_id").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  // The authoritative migration uses COALESCE so a null line reference still participates in identity uniqueness.
  sourceIdentityKey: uniqueIndex("stock_reservations_source_identity_key")
    .on(table.businessId, table.sourceNamespace, table.sourceReference, table.sourceLineReference),
  positionStatusIdx: index("stock_reservations_position_status_idx").on(table.inventoryPositionId, table.status),
  businessCreatedIdx: index("stock_reservations_business_created_idx").on(table.businessId, table.createdAt, table.id),
  positiveQuantity: check("stock_reservations_quantity_positive", sql`${table.quantity} > 0`),
  sourceNamespaceNonblank: check("stock_reservations_namespace_nonblank", sql`length(btrim(${table.sourceNamespace})) > 0`),
  sourceReferenceNonblank: check("stock_reservations_reference_nonblank", sql`length(btrim(${table.sourceReference})) > 0`),
}));

export const inventorySchema = {
  inventoryPositions,
  stockMovements,
  idempotencyRecords,
  outboxEvents,
  stockReservations,
};

export type InventoryDatabaseSchema = typeof inventorySchema;
