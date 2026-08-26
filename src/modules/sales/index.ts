/** Public surface placeholder. Sales behavior begins in Sprint 3. */
export {};
export {
  SALES_CHANNELS,
  PAYMENT_TERMS,
  PAYMENT_METHODS,
  FULFILLMENT_STATUSES,
  ORDER_ITEM_TARGET_TYPES,
  PRICE_TIERS,
  PAYMENT_STATUSES,
  SalesDomainError,
  assertOperatingMoney,
  calculateOrderItemSnapshot,
  derivePaymentState,
  requirePhysicalStorePayNow,
  sumOrderItems,
  type FulfillmentStatus,
  type Order,
  type OrderItem,
  type OrderItemSnapshot,
  type OrderItemTargetType,
  type PaymentDerivation,
  type Payment,
  type PaymentRecord,
  type PaymentMethod,
  type PaymentStatus,
  type PaymentTerms,
  type PriceTier,
  type SalesChannel,
  type SalesDomainErrorCode,
} from "./domain/entities";
export {
  asOrderId,
  asOrderItemId,
  asPaymentId,
  type OrderId,
  type OrderItemId,
  type PaymentId,
} from "./domain/identifiers";
export {
  COMPLETE_PHYSICAL_SALE_EVENT_TYPE,
  COMPLETE_PHYSICAL_SALE_OPERATION_NAMESPACE,
  CompletePhysicalSale,
  CompletePhysicalSaleError,
  SALES_INTERNAL_OPERATION_MARKER,
  type CompletePhysicalSaleCommand,
  type CompletePhysicalSaleErrorCode,
  type CompletePhysicalSaleItemResult,
  type CompletePhysicalSaleLine,
  type CompletePhysicalSalePayment,
  type CompletePhysicalSalePaymentResult,
  type CompletePhysicalSaleResult,
} from "./application/commands/complete-physical-sale";
export {
  SalesRepositoryError,
  type ClaimSalesIdempotencyInput,
  type SalesIdempotencyClaim,
  type SalesIdempotencyRecord,
  type SalesOrderInsert,
  type SalesOrderItemInsert,
  type SalesOutboxInsert,
  type SalesPaymentInsert,
  type SalesRepository,
  type SalesRepositoryErrorCode,
  type SalesRepositoryFactory,
} from "./application/ports/sales-repository";
export type { SalesExecutionContextProvider } from "./application/ports/sales-context";
export {
  DrizzleSalesRepository,
  DrizzleSalesRepositoryFactory,
} from "./infrastructure/drizzle-sales-repository";
export {
  createSalesRequestRuntime,
  type SalesRequestRuntime,
  type SalesRequestSelection,
} from "./infrastructure/sales-request-runtime";
