import type { DatabaseConnection } from "./client";
import type { TransactionContext, TransactionManager } from "../../primitives/transaction";
import type { ActorId } from "../../primitives/identifiers";

export type TransactionWork<T> = (context: TransactionContext) => Promise<T>;

export class DrizzleTransactionManager implements TransactionManager {
  constructor(private readonly connection: Pick<DatabaseConnection, "sql">) {}

  withinTransaction<T>(work: TransactionWork<T>): Promise<T> {
    return this.runInTransaction(work);
  }

  withinActorTransaction<T>(actorId: ActorId, work: TransactionWork<T>): Promise<T> {
    return this.runInTransaction(async (context) => {
      await context.query("set local role inventory_app");
      await context.query("select set_config('request.jwt.claim.sub', $1, true)", [actorId]);
      return work(context);
    });
  }

  private runInTransaction<T>(work: TransactionWork<T>): Promise<T> {
    return this.connection.sql.begin(async (transaction) => {
      // postgres' TransactionSql intentionally omits Sql.options, while
      // Drizzle's postgres-js adapter uses it to install type parsers. Share
      // the parent client's options without changing the transaction handle
      // or moving any query outside the caller-owned transaction.
      const drizzleDriver = Object.assign(transaction, { options: this.connection.sql.options });
      const context: TransactionContext = {
        kind: "transaction",
        driver: drizzleDriver,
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

  withinActorTransaction<T>(_actorId: ActorId, _work: TransactionWork<T>): Promise<T> {
    return Promise.reject(new Error("TransactionManager is not configured for Sprint 0"));
  }
}
