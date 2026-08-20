import type { DatabaseConnection } from "./client";
import type { TransactionContext, TransactionManager } from "../../primitives/transaction";

export type TransactionWork<T> = (context: TransactionContext) => Promise<T>;

export class DrizzleTransactionManager implements TransactionManager {
  constructor(private readonly connection: Pick<DatabaseConnection, "sql">) {}

  withinTransaction<T>(work: TransactionWork<T>): Promise<T> {
    return this.connection.sql.begin(async (transaction) => {
      const context: TransactionContext = {
        kind: "transaction",
        query: (statement, parameters) =>
          transaction.unsafe(statement, (parameters ? [...parameters] : []) as never[]).then((rows) => rows as readonly Record<string, unknown>[]),
      };
      return work(context);
    }) as unknown as Promise<T>;
  }
}

/**
 * Contract-only adapter point for the first Tier-1 use cases.
 * A future implementation must bind this context to the caller-owned Drizzle transaction.
 */
export class UnconfiguredTransactionManager implements TransactionManager {
  withinTransaction<T>(_work: TransactionWork<T>): Promise<T> {
    return Promise.reject(new Error("TransactionManager is not configured for Sprint 0"));
  }
}
