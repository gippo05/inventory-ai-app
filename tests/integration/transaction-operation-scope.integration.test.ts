import { eq } from "drizzle-orm";
import { pgTable, text } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres, { type Sql, type TransactionSql } from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  TransactionCommitError,
  TransactionScopeError,
  type TransactionContext,
  type TransactionOperation,
} from "../../src/shared/primitives/transaction";
import { createDatabaseConnection, type DatabaseConnection } from "../../src/shared/infrastructure/database/client";
import { isPostgresError, postgresErrorCode } from "../../src/shared/infrastructure/database/postgres-error";
import {
  DrizzleTransactionManager,
  getInternalTransactionHandle,
} from "../../src/shared/infrastructure/database/transaction-manager";

const tempItems = pgTable("phase2a1_tmp_items", {
  id: text("id").primaryKey(),
  val: text("val").notNull(),
});

const DEFERRED_COMMIT_CASES: ReadonlyArray<{
  readonly code: string;
  readonly reason: string;
  readonly triggerSql: string;
}> = [
  {
    code: "23514",
    reason: "INVALID_STATE",
    triggerSql:
      "create or replace function pg_temp.p2a1_fail_23514() returns trigger language plpgsql as $$ begin raise exception using errcode = '23514', message = 'deferred_23514'; end; $$; create constraint trigger p2a1_trig_23514 after insert on phase2a1_def deferrable initially deferred for each row execute function pg_temp.p2a1_fail_23514();",
  },
  {
    code: "42501",
    reason: "NOT_AUTHORIZED",
    triggerSql:
      "create or replace function pg_temp.p2a1_fail_42501() returns trigger language plpgsql as $$ begin raise exception using errcode = '42501', message = 'deferred_42501'; end; $$; create constraint trigger p2a1_trig_42501 after insert on phase2a1_def deferrable initially deferred for each row execute function pg_temp.p2a1_fail_42501();",
  },
  {
    code: "23505",
    reason: "CONFLICT",
    triggerSql:
      "create or replace function pg_temp.p2a1_fail_23505() returns trigger language plpgsql as $$ begin raise exception using errcode = '23505', message = 'deferred_23505'; end; $$; create constraint trigger p2a1_trig_23505 after insert on phase2a1_def deferrable initially deferred for each row execute function pg_temp.p2a1_fail_23505();",
  },
];

async function captureRejection(work: () => Promise<unknown>): Promise<unknown> {
  try {
    await work();
    return undefined;
  } catch (error) {
    return error;
  }
}

async function scopeErrorCode(work: () => Promise<unknown>): Promise<string | undefined> {
  const rejected = await captureRejection(work);
  return rejected instanceof TransactionScopeError ? rejected.code : undefined;
}

async function readMarkers(tx: TransactionContext) {
  const rows = await tx.query(
    "select current_setting('request.sales_internal_operation', true) as sales, current_setting('request.inventory_internal_operation', true) as inventory",
  );
  return rows[0];
}

function runDuplicateKeyInScope(
  manager: DrizzleTransactionManager,
  op: TransactionOperation,
  mode: "opaque" | "wrapped" | "swallowed",
): Promise<unknown> {
  return captureRejection(() =>
    manager.withinTransaction(async (tx) => {
      await tx.query("create temp table phase2a1_tmp_dup (id text primary key) on commit drop");
      await tx.withOperationScope(op, async (scoped) => {
        await scoped.query("insert into phase2a1_tmp_dup values ('x')");
        const pgErr = await captureRejection(() => scoped.query("insert into phase2a1_tmp_dup values ('x')"));
        expect(postgresErrorCode(pgErr)).toBe("23505");
        if (mode === "opaque") throw new Error("OPAQUE_APP_ERROR");
        if (mode === "wrapped") {
          const mid = new Error("mid-wrapper", { cause: pgErr });
          throw new Error("outer-wrapper", { cause: mid });
        }
      });
      return "swallowed-ok";
    }),
  );
}

function createRestoreDropSql(realSql: Sql, targetRestoreValue: string): Sql {
  return new Proxy(realSql, {
    get(target, prop) {
      if (prop !== "begin") return Reflect.get(target, prop, target);
      return (work: (tx: TransactionSql) => Promise<unknown>) =>
        target.begin((realTx) => {
          const proxiedTx = new Proxy(realTx, {
            get(txTarget, txProp) {
              if (txProp === "unsafe") {
                return (stmt: string, params: unknown[] = []) => {
                  if (stmt.includes("set_config") && params[1] === targetRestoreValue) {
                    return Promise.reject(new Error("pg17-restore-transport-drop"));
                  }
                  return txTarget.unsafe(stmt, params as never[]);
                };
              }
              return Reflect.get(txTarget, txProp, txTarget);
            },
          });
          return work(proxiedTx);
        });
    },
  });
}

describe("Phase 2A.1 transaction operation scope PG17 integration", () => {
  let connection: DatabaseConnection;
  let manager: DrizzleTransactionManager;

  beforeAll(async () => {
    connection = createDatabaseConnection();
    await connection.sql`select 1`;
    manager = new DrizzleTransactionManager(connection);
  });

  afterAll(async () => {
    await connection?.close();
  });

  it("preserves cross-channel and sequential same-channel nesting, restores ambient markers, and does not leak to pool", async () => {
    const snapshots: Array<Record<string, unknown> | undefined> = [];

    await manager.withinTransaction(async (tx) => {
      await tx.query(
        "select set_config('request.sales_internal_operation', 'ambient-sales', true), set_config('request.inventory_internal_operation', 'ambient-inv', true)",
      );
      await tx.withOperationScope("sales.inspect-return", async (salesTx) => {
        snapshots.push(await readMarkers(salesTx));
        await salesTx.withOperationScope("inventory.restock-returned", async (invTx) => {
          snapshots.push(await readMarkers(invTx));
          await invTx.withOperationScope("inventory.adjust-stock", async (nestedInvTx) => {
            snapshots.push(await readMarkers(nestedInvTx));
          });
          snapshots.push(await readMarkers(invTx));
        });
        snapshots.push(await readMarkers(salesTx));
      });
      expect(await readMarkers(tx)).toEqual({ sales: "ambient-sales", inventory: "ambient-inv" });
    });

    expect(snapshots).toEqual([
      { sales: "sales.inspect-return", inventory: "ambient-inv" },
      { sales: "sales.inspect-return", inventory: "inventory.restock-returned" },
      { sales: "sales.inspect-return", inventory: "inventory.adjust-stock" },
      { sales: "sales.inspect-return", inventory: "inventory.restock-returned" },
      { sales: "sales.inspect-return", inventory: "ambient-inv" },
    ]);

    const afterCommit = await connection.sql`
      select current_setting('request.sales_internal_operation', true) as sales,
             current_setting('request.inventory_internal_operation', true) as inventory
    `;
    expect({
      sales: afterCommit[0]?.sales || "",
      inventory: afterCommit[0]?.inventory || "",
    }).toEqual({ sales: "", inventory: "" });
  });

  it("handles Drizzle .returning(), opaque/wrapped SQL failures without 25P02 masking, and swallowed SQL separately from commit", async () => {
    const drizzleErr = await captureRejection(() =>
      manager.withinTransaction(async (tx) => {
        await tx.query("create temp table phase2a1_tmp_items (id text primary key, val text not null) on commit drop");
        await tx.withOperationScope("inventory.receive-stock", async (scoped) => {
          expect(getInternalTransactionHandle(scoped).driver).toBe(scoped.driver);
          const db = drizzle(scoped.driver as Sql);
          await db.insert(tempItems).values({ id: "k1", val: "v1" }).returning();
          expect(await db.select().from(tempItems).where(eq(tempItems.id, "k1"))).toHaveLength(1);
          await db.insert(tempItems).values({ id: "k1", val: "v2" }).returning();
        });
      }),
    );

    expect({
      isCommitErr: drizzleErr instanceof TransactionCommitError,
      code: postgresErrorCode(drizzleErr),
      isPg: isPostgresError(drizzleErr),
      causeIsPg: (drizzleErr as { cause?: unknown }).cause instanceof postgres.PostgresError,
    }).toEqual({ isCommitErr: false, code: "23505", isPg: true, causeIsPg: true });

    const opaqueErr = await runDuplicateKeyInScope(manager, "inventory.adjust-stock", "opaque");
    expect((opaqueErr as Error).message).toBe("OPAQUE_APP_ERROR");

    const wrappedErr = await runDuplicateKeyInScope(manager, "inventory.consume", "wrapped");
    expect({
      message: (wrappedErr as Error).message,
      code: postgresErrorCode(wrappedErr),
      isPg: isPostgresError(wrappedErr),
    }).toEqual({ message: "outer-wrapper", code: "23505", isPg: true });

    const swallowedErr = await runDuplicateKeyInScope(manager, "inventory.reserve", "swallowed");
    expect({
      isCommitErr: swallowedErr instanceof TransactionCommitError,
      isPgErr: swallowedErr instanceof postgres.PostgresError,
      code: (swallowedErr as postgres.PostgresError).code,
    }).toEqual({ isCommitErr: false, isPgErr: true, code: "23505" });
  });

  it("restores markers on synthetic EPIPE rejection and leaves PostgreSQL transaction usable", async () => {
    const epipe = Object.assign(new Error("write EPIPE"), { code: "EPIPE", errno: "EPIPE" });
    expect(isPostgresError(epipe)).toBe(false);

    await manager.withinTransaction(async (tx) => {
      await tx.query("select set_config('request.inventory_internal_operation', 'prior-epipe', true)");
      const caught = await captureRejection(() => tx.withOperationScope("inventory.release", () => { throw epipe; }));
      expect(caught).toBe(epipe);
      expect((await readMarkers(tx))?.inventory).toBe("prior-epipe");
    });
  });

  it("classifies deferred COMMIT trigger failures as TransactionCommitError on PG17", async () => {
    const observed: Array<{ readonly phase: string; readonly reason: string; readonly code: string | undefined; readonly pgCause: boolean }> = [];

    for (const deferredCase of DEFERRED_COMMIT_CASES) {
      const deferredTriggerSql = deferredCase.triggerSql;
      const commitErr = await captureRejection(() =>
        manager.withinTransaction(async (tx) => {
          await tx.query("create temp table phase2a1_def (id int primary key) on commit drop");
          await tx.query(deferredTriggerSql);
          await tx.withOperationScope("sales.complete-physical-sale", async (scoped) => {
            await scoped.query("insert into phase2a1_def values (1)");
          });
          return "callback-settled";
        }),
      );
      const typed = commitErr as TransactionCommitError;
      observed.push({
        phase: typed.phase,
        reason: typed.reason,
        code: typed.code,
        pgCause: typed.cause instanceof postgres.PostgresError,
      });
    }

    expect(observed).toEqual([
      { phase: "commit", reason: "INVALID_STATE", code: "23514", pgCause: true },
      { phase: "commit", reason: "NOT_AUTHORIZED", code: "42501", pgCause: true },
      { phase: "commit", reason: "CONFLICT", code: "23505", pgCause: true },
    ]);
  });

  it("blocks silent commit on PG17 cleanup failure and preserves primary error when scope work throws", async () => {
    const dropManager = new DrizzleTransactionManager({ sql: createRestoreDropSql(connection.sql, "prior-cleanup") });

    const normalCode = await scopeErrorCode(() =>
      dropManager.withinTransaction(async (tx) => {
        await tx.query("select set_config('request.inventory_internal_operation', 'prior-cleanup', true)");
        await tx.withOperationScope("inventory.reserve-wholesale", async (scoped) => {
          expect((await readMarkers(scoped))?.inventory).toBe("inventory.reserve-wholesale");
        });
      }),
    );

    let observedPrimary: unknown;
    const poisonedCode = await scopeErrorCode(() =>
      dropManager.withinTransaction(async (tx) => {
        await tx.query("select set_config('request.inventory_internal_operation', 'prior-cleanup', true)");
        observedPrimary = await captureRejection(() =>
          tx.withOperationScope("inventory.release-wholesale-reservation", () => {
            throw new Error("PG17_PRIMARY_ERR");
          }),
        );
        return "attempt-silent-commit";
      }),
    );

    expect({
      normalCode,
      poisonedCode,
      primaryMsg: (observedPrimary as Error).message,
    }).toEqual({
      normalCode: "CLEANUP_FAILED",
      poisonedCode: "CLEANUP_FAILED",
      primaryMsg: "PG17_PRIMARY_ERR",
    });
  });

  it("rejects overlapping scopes during setup race, invalid operations, and stale handles on PG17", async () => {
    let exitedChild!: TransactionContext;
    let exitedRoot!: TransactionContext;
    const recordedCodes: Record<string, string | undefined> = {};

    await manager.withinTransaction(async (tx) => {
      exitedRoot = tx;
      await tx.query("create temp table phase2a1_tmp_items (id text primary key, val text not null) on commit drop");

      const bogusOp: TransactionOperation = "inventory.arbitrary" as never;
      expect(await scopeErrorCode(() => tx.withOperationScope(bogusOp, () => Promise.resolve("nope")))).toBe("INVALID_OPERATION");

      const raceWinner = tx.withOperationScope("inventory.fulfill-available", async (activeScope) => {
        exitedChild = activeScope;
        recordedCodes.outerQuery = await scopeErrorCode(() => tx.query("select 1"));
        return (await readMarkers(activeScope))?.inventory;
      });
      recordedCodes.concurrentScope = await scopeErrorCode(() =>
        tx.withOperationScope("inventory.consume", () => Promise.resolve("unexpected")),
      );
      recordedCodes.winnerMarker = String(await raceWinner);

      recordedCodes.staleChildQuery = await scopeErrorCode(() => exitedChild.query("select 1"));
      recordedCodes.staleChildScope = await scopeErrorCode(() => exitedChild.withOperationScope("sales.create-return", () => Promise.resolve(1)));
      const staleDrizzle = await captureRejection(() => drizzle(exitedChild.driver as Sql).select().from(tempItems));
      const drizzleCause = (staleDrizzle as { cause?: unknown }).cause;
      recordedCodes.staleChildDrizzle = drizzleCause instanceof TransactionScopeError ? drizzleCause.code : undefined;
    });

    recordedCodes.staleRootQuery = await scopeErrorCode(() => exitedRoot.query("select 1"));

    expect(recordedCodes).toEqual({
      outerQuery: "OVERLAPPING_SCOPE",
      concurrentScope: "OVERLAPPING_SCOPE",
      winnerMarker: "inventory.fulfill-available",
      staleChildQuery: "STALE_HANDLE",
      staleChildScope: "STALE_HANDLE",
      staleChildDrizzle: "STALE_HANDLE",
      staleRootQuery: "STALE_HANDLE",
    });
  });
});
