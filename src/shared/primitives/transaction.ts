import type { ActorId } from "./identifiers";

export {
  TransactionCommitError,
  type TransactionCommitErrorReason,
} from "./transaction-commit-error";
export {
  TransactionScopeError,
  type TransactionScopeErrorCode,
} from "./transaction-scope-error";

export const TRANSACTION_OPERATIONS = [
  "inventory.adjust-stock",
  "inventory.consume",
  "inventory.fulfill-available",
  "inventory.fulfill-wholesale-reservation",
  "inventory.receive-stock",
  "inventory.release",
  "inventory.release-wholesale-reservation",
  "inventory.reserve",
  "inventory.reserve-bundle",
  "inventory.reserve-wholesale",
  "inventory.restock-returned",
  "sales.approve-refund",
  "sales.cancel-wholesale-order",
  "sales.complete-physical-sale",
  "sales.create-return",
  "sales.create-wholesale-order",
  "sales.fulfill-wholesale-order",
  "sales.inspect-return",
  "sales.receive-return",
  "sales.record-order-payment",
  "sales.reject-refund",
  "sales.request-refund",
] as const;

export type TransactionOperation = (typeof TRANSACTION_OPERATIONS)[number];

const TRANSACTION_OPERATION_SET: ReadonlySet<string> = new Set(TRANSACTION_OPERATIONS);

/**
 * Runtime type guard for closed internal transaction operation identifiers.
 */
export function isTransactionOperation(value: unknown): value is TransactionOperation {
  return typeof value === "string" && TRANSACTION_OPERATION_SET.has(value);
}

export interface TransactionQuery {
  query(statement: string, parameters?: readonly unknown[]): Promise<readonly Record<string, unknown>[]>;
}

export interface TransactionContext {
  readonly kind: "transaction";
  readonly query: TransactionQuery["query"];
  /** Provider-specific transaction handle kept opaque to application code. */
  readonly driver: unknown;
  /**
   * Executes work within a closed, transaction-local internal operation scope
   * and restores the prior marker on normal exit or non-DB error.
   */
  withOperationScope<T>(
    operation: TransactionOperation,
    work: (scopedContext: TransactionContext) => Promise<T>,
  ): Promise<T>;
}

export interface TransactionManager {
  withinTransaction<T>(work: (context: TransactionContext) => Promise<T>): Promise<T>;
  /**
   * Runs work under the fixed application authorization role and the verified
   * request actor. The actor value is transaction-local and cannot leak to a
   * subsequent pooled operation.
   */
  withinActorTransaction<T>(actorId: ActorId, work: (context: TransactionContext) => Promise<T>): Promise<T>;
}
