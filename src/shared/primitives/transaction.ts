export interface TransactionQuery {
  query(statement: string, parameters?: readonly unknown[]): Promise<readonly Record<string, unknown>[]>;
}

export interface TransactionContext {
  readonly kind: "transaction";
  readonly query: TransactionQuery["query"];
}

export interface TransactionManager {
  withinTransaction<T>(work: (context: TransactionContext) => Promise<T>): Promise<T>;
}
