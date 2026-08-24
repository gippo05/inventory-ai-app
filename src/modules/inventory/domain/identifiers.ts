import type { Brand } from "../../../shared/primitives/identifiers";

export type InventoryPositionId = Brand<string, "InventoryPositionId">;
export type StockMovementId = Brand<string, "StockMovementId">;
export type StockReservationId = Brand<string, "StockReservationId">;
export type OutboxEventId = Brand<string, "OutboxEventId">;

export const asInventoryPositionId = (value: string): InventoryPositionId => value as InventoryPositionId;
export const asStockMovementId = (value: string): StockMovementId => value as StockMovementId;
export const asStockReservationId = (value: string): StockReservationId => value as StockReservationId;
export const asOutboxEventId = (value: string): OutboxEventId => value as OutboxEventId;
