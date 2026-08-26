import type { Brand } from "../../../shared/primitives/identifiers";

export type OrderId = Brand<string, "OrderId">;
export type OrderItemId = Brand<string, "OrderItemId">;
export type PaymentId = Brand<string, "PaymentId">;

export const asOrderId = (value: string): OrderId => value as OrderId;
export const asOrderItemId = (value: string): OrderItemId => value as OrderItemId;
export const asPaymentId = (value: string): PaymentId => value as PaymentId;
