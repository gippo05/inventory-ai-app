import type { ActorId } from "./identifiers";

export interface TransactionQuery {
  query(statement: string, parameters?: readonly unknown[]): Promise<readonly Record<string, unknown>[]>;
}

export interface TransactionContext {
  readonly kind: "transaction";
  readonly query: TransactionQuery["query"];
  /** Provider-specific transaction handle kept opaque to application code. */
  readonly driver: unknown;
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
