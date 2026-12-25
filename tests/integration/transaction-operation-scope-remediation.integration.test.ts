import { sql as drizzleSql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres, { type Sql, type TransactionSql } from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  TransactionCommitError,
  TransactionScopeError,
  type TransactionContext,
} from "../../src/shared/primitives/transaction";
import { createDatabaseConnection, type DatabaseConnection } from "../../src/shared/infrastructure/database/client";
import { isPostgresError, postgresErrorCode } from "../../src/shared/infrastructure/database/postgres-error";
import {
  DrizzleTransactionManager,
  getInternalTransactionHandle,
  withTransactionContext,
} from "../../src/shared/infrastructure/database/transaction-manager";

const MARKER_SQL = "select current_setting('request.inventory_internal_operation', true) as marker";
const PRIOR_SQL = "select set_config('request.inventory_internal_operation', 'qa-ambient', true)";

type UnsafeParams = Parameters<TransactionSql["unsafe"]>[1];
type UnsafeResult = Awaited<ReturnType<TransactionSql["unsafe"]>>;

function requireSqlDriver(context: TransactionContext): Sql {
  const { driver } = context;
  if (driver !== null && driver instanceof Object && "unsafe" in driver && "options" in driver) {
    // SAFETY: Verified public context.driver object exposes the postgres.js Sql interface.
    return driver as Sql;
  }
  throw new Error("Expected SQL transaction driver");
}

interface Deferred<T = void> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason?: Error) => void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: Error) => void;
  const promise = new Promise<T>((r, rej) => { resolve = r; reject = rej; });
  return { promise, resolve, reject };
}

function scopeCodeSync<T>(fn: () => T): string | undefined {
  try {
    fn();
    return undefined;
  } catch (error) {
    return error instanceof Error ? scopeCodeOf(error) : undefined;
  }
}

async function captureRejection<T>(work: () => Promise<T>): Promise<Error | undefined> {
  try {
    await work();
    return undefined;
  } catch (error) {
    if (error instanceof Error) return error;
    throw new Error(`Unexpected non-Error rejection: ${String(error)}`, { cause: error });
  }
}

function scopeCodeOf(error: Error | undefined): string | undefined {
  if (error instanceof TransactionScopeError) return error.code;
  return error?.cause instanceof TransactionScopeError ? error.cause.code : undefined;
}

function pgCodeOf(error: Error | undefined): string | undefined {
  return error instanceof postgres.PostgresError ? error.code : undefined;
}

function causePgCodeOf(error: Error | undefined): string | undefined {
  return error?.cause instanceof postgres.PostgresError ? error.cause.code : undefined;
}

function wrapBeginUnsafe(
  realSql: Sql,
  intercept: (raw: TransactionSql, stmt: string, args: UnsafeParams) => Promise<UnsafeResult>,
): Sql {
  const wrapTx = (raw: TransactionSql): TransactionSql =>
    new Proxy(raw, {
      get(txTarget, txProp) {
        if (txProp !== "unsafe") return Reflect.get(txTarget, txProp, txTarget);
        return (stmt: string, args: UnsafeParams = []) => intercept(txTarget, stmt, args);
      },
    });
  return new Proxy(realSql, {
    get(target, prop) {
      if (prop !== "begin") return Reflect.get(target, prop, target);
      return <T>(work: (tx: TransactionSql) => Promise<T>) => target.begin((raw) => work(wrapTx(raw)));
    },
  });
}

function createUndefinedRestoreFaultSql(realSql: Sql, targetValue: string): Sql {
  return wrapBeginUnsafe(realSql, (raw, stmt, args) =>
    stmt.includes("set_config($1, $2, true)") && args?.[1] === targetValue
      ? Promise.reject()
      : raw.unsafe(stmt, args),
  );
}

function wrapBeginWithRollbackBarrier(realSql: Sql, started: Deferred, release: Deferred): Sql {
  return new Proxy(realSql, {
    get(target, prop) {
      if (prop !== "begin") return Reflect.get(target, prop, target);
      return <T>(work: (tx: TransactionSql) => Promise<T>) =>
        target.begin(async (raw) => {
          try {
            return await work(raw);
          } catch (error) {
            started.resolve();
            await release.promise;
            throw error;
          }
        });
    },
  });
}

async function drainAsyncIterable<T>(iterable: AsyncIterable<T>): Promise<number> {
  let count = 0;
  for await (const item of iterable) {
    if (item !== undefined) count += 1;
  }
  return count;
}

interface CapturedScopeHandles {
  lazy?: ReturnType<Sql["unsafe"]>;
  tagged?: ReturnType<Sql["unsafe"]>;
  exec?: ReturnType<Sql["unsafe"]>;
  forEach?: ReturnType<Sql["unsafe"]>;
  cursorIter?: AsyncIterable<readonly postgres.Row[]>;
  cursorCb?: Promise<postgres.ExecutionResult<postgres.Row>>;
  readable?: ReturnType<Sql["unsafe"]>;
  drizzle?: ReturnType<ReturnType<typeof drizzle>["execute"]>;
}

async function runLazyPostgresProbe(manager: DrizzleTransactionManager) {
  const codes: Record<string, string | undefined> = {};
  let validDrizzleMarker: unknown;
  await manager.withinTransaction(async (tx) => {
    await tx.query(PRIOR_SQL);
    const captured: CapturedScopeHandles = {};

    await tx.withOperationScope("inventory.release", (child) => {
      const drv = requireSqlDriver(child);
      captured.lazy = drv.unsafe(MARKER_SQL);
      captured.tagged = drv`select current_setting('request.inventory_internal_operation', true) as marker`;
      captured.exec = drv.unsafe(MARKER_SQL);
      captured.forEach = drv.unsafe(MARKER_SQL);
      captured.cursorIter = drv.unsafe(MARKER_SQL).cursor(1);
      captured.cursorCb = drv.unsafe(MARKER_SQL).cursor(1, () => {});
      captured.readable = drv.unsafe("copy (select 1) to stdout");
      captured.drizzle = drizzle(drv).execute(drizzleSql.raw(MARKER_SQL));
      return Promise.resolve();
    });

    codes.childLazy = scopeCodeOf(await captureRejection(() => Promise.resolve(captured.lazy)));
    codes.childTagged = scopeCodeOf(await captureRejection(() => Promise.resolve(captured.tagged)));
    codes.childExec = scopeCodeOf(await captureRejection(() => Promise.resolve(captured.exec!.execute())));
    codes.childForEach = scopeCodeOf(await captureRejection(() => Promise.resolve(captured.forEach!.forEach(() => {}))));
    codes.childCursorIter = scopeCodeOf(await captureRejection(() => drainAsyncIterable(captured.cursorIter!)));
    codes.childCursorCb = scopeCodeOf(await captureRejection(() => Promise.resolve(captured.cursorCb)));
    codes.childReadable = scopeCodeOf(
      await captureRejection(async () => {
        const stream = await captured.readable!.readable();
        await drainAsyncIterable(stream);
      }),
    );
    codes.childDrizzle = scopeCodeOf(await captureRejection(() => Promise.resolve(captured.drizzle)));

    const parentDrv = requireSqlDriver(tx);
    const parentLazy = parentDrv.unsafe(MARKER_SQL);
    const parentDrizzle = drizzle(parentDrv).execute(drizzleSql.raw(MARKER_SQL));
    await tx.withOperationScope("inventory.reserve", async () => {
      codes.parentLazy = scopeCodeOf(await captureRejection(() => Promise.resolve(parentLazy)));
      codes.parentDrizzle = scopeCodeOf(await captureRejection(() => Promise.resolve(parentDrizzle)));
    });

    validDrizzleMarker = (await drizzle(requireSqlDriver(tx)).execute(drizzleSql.raw(MARKER_SQL)))[0]?.marker;
  });
  return { ...codes, validDrizzleMarker };
}

async function runLifecycleProbe(realSql: Sql) {
  const rbStarted = createDeferred();
  const rbRelease = createDeferred();
  const primary = new Error("pg17-root-callback-rejected");
  let endedRoot!: TransactionContext;
  const rbManager = new DrizzleTransactionManager({ sql: wrapBeginWithRollbackBarrier(realSql, rbStarted, rbRelease) });
  const failedTx = captureRejection(() =>
    rbManager.withinTransaction((tx) => {
      endedRoot = tx;
      return Promise.resolve().then(() => {
        throw primary;
      });
    }),
  );

  await rbStarted.promise;
  const staleQueryCode = scopeCodeOf(await captureRejection(() => endedRoot.query("select 123 as ended_callback")));
  const staleAccessorCode = scopeCodeOf(await captureRejection(() => Promise.resolve().then(() => getInternalTransactionHandle(endedRoot))));
  rbRelease.resolve();
  const finalRollbackErr = await failedTx;

  const setupStarted = createDeferred();
  const setupRelease = createDeferred();
  let outerClosed = false;
  let setConfigAfterClose = false;
  const setupSql = wrapBeginUnsafe(realSql, (raw, stmt, args) => {
    if (outerClosed && stmt.includes("set_config")) setConfigAfterClose = true;
    if (!stmt.includes("current_setting($1, true)")) return raw.unsafe(stmt, args);
    setupStarted.resolve();
    return setupRelease.promise.then(() => raw.unsafe(stmt, args));
  });

  let detached!: Promise<Error | undefined>;
  let detachedWorkRan = false;
  const outerErr = await captureRejection(() =>
    new DrizzleTransactionManager({ sql: setupSql }).withinTransaction(async (tx) => {
      detached = captureRejection(() =>
        tx.withOperationScope("inventory.release", () => {
          detachedWorkRan = true;
          return Promise.resolve("detached-ran");
        }),
      );
      await setupStarted.promise;
      return "outer-done";
    }),
  );
  outerClosed = true;
  setupRelease.resolve();
  const detachedErr = await detached;

  return {
    staleQueryCode,
    staleAccessorCode,
    primaryPreserved: finalRollbackErr === primary,
    outerCode: scopeCodeOf(outerErr),
    detachedCode: scopeCodeOf(detachedErr),
    detachedWorkRan,
    setConfigAfterClose,
  };
}

async function runHandoffRacePostgresProbe(realSql: Sql, rootMode: "resolve" | "reject") {
  const ready = createDeferred<UnsafeResult>();
  const markerResult = createDeferred<UnsafeResult>();
  const rootDone = createDeferred<string>();
  const primary = new Error("pg17-root-primary-handoff-error");
  let setConfigCalls = 0;
  let held = false;

  const raceSql = wrapBeginUnsafe(realSql, (raw, stmt, args) => {
    if (stmt.includes("set_config($1, $2, true)")) {
      setConfigCalls += 1;
      if (!held && args?.[1] === "inventory.release") {
        held = true;
        void raw.unsafe(stmt, args).then(
          (rows) => ready.resolve(rows),
          (error) => ready.reject(error instanceof Error ? error : new Error(String(error))),
        );
        return markerResult.promise;
      }
    }
    return raw.unsafe(stmt, args);
  });

  let capturedRoot!: TransactionContext;
  let detached!: Promise<Error | undefined>;
  let detachedWorkRan = false;
  let rootHandleBeforeSettle: string | undefined;
  let rootHandleAfterSettle: string | undefined;
  let detachedWorkRanAtRootClose = false;

  const outerPromise = captureRejection(() =>
    new DrizzleTransactionManager({ sql: raceSql }).withinTransaction((tx) => {
      capturedRoot = tx;
      detached = captureRejection(() =>
        tx.withOperationScope("inventory.release", () => {
          detachedWorkRan = true;
          return Promise.resolve("detached-ran");
        }),
      );
      return rootDone.promise;
    }),
  );

  const markerRows = await ready.promise;
  markerResult.resolve(markerRows);
  queueMicrotask(() => {
    rootHandleBeforeSettle = scopeCodeSync(() => getInternalTransactionHandle(capturedRoot));
    if (rootMode === "resolve") rootDone.resolve("outer-done");
    else rootDone.reject(primary);
    queueMicrotask(() => {
      rootHandleAfterSettle = scopeCodeSync(() => getInternalTransactionHandle(capturedRoot));
      detachedWorkRanAtRootClose = detachedWorkRan;
    });
  });

  const outerErr = await outerPromise;
  const detachedErr = await detached;
  const afterMarker = (await realSql.unsafe(MARKER_SQL))[0]?.marker ?? "";
  return {
    outerCode: scopeCodeOf(outerErr),
    primaryPreserved: outerErr === primary,
    detachedCode: scopeCodeOf(detachedErr),
    detachedWorkRan,
    detachedWorkRanAtRootClose,
    rootHandleBeforeSettle,
    rootHandleAfterSettle,
    setConfigCalls,
    afterMarker,
  };
}

async function runSqlStateAndLookAlikeProbe(manager: DrizzleTransactionManager) {
  const drizzle3f = await captureRejection(() =>
    manager.withinTransaction(async (tx) => {
      await tx.withOperationScope("inventory.release", async (child) => {
        await drizzle(requireSqlDriver(child)).execute(
          drizzleSql.raw("create table phase2a1_qa_nonexistent_schema.test (id int)"),
        );
      });
    }),
  );
  const swallowed3f = await captureRejection(() =>
    manager.withinTransaction(async (tx) => {
      await captureRejection(() => tx.query("create table phase2a1_qa_nonexistent_schema.test (id int)"));
      return "resolved-callback";
    }),
  );
  let lookAlikePreserved = false;
  let restoredMarker: unknown;
  await manager.withinTransaction(async (tx) => {
    await tx.query(PRIOR_SQL);
    const lookAlike = Object.assign(new Error("QA plain app error"), { name: "PostgresError", severity: "ERROR", code: "23505" });
    const got = await captureRejection(() => tx.withOperationScope("inventory.release", () => { throw lookAlike; }));
    lookAlikePreserved = got === lookAlike;
    restoredMarker = (await tx.query(MARKER_SQL))[0]?.marker;
  });

  return {
    drizzle3fCause: causePgCodeOf(drizzle3f),
    drizzle3fExtracted: postgresErrorCode(drizzle3f),
    drizzle3fIsPg: isPostgresError(drizzle3f),
    swallowedIsCommit: swallowed3f instanceof TransactionCommitError,
    swallowedCode: pgCodeOf(swallowed3f),
    lookAlikePreserved,
    restoredMarker,
  };
}

describe("Phase 2A.1 QA remediation regressions (PG17)", () => {
  let connection: DatabaseConnection;
  let manager: DrizzleTransactionManager;

  beforeAll(async () => {
    connection = createDatabaseConnection(undefined, { max: 1 });
    await connection.sql`select 1`;
    manager = new DrizzleTransactionManager(connection);
  });

  afterAll(async () => {
    await connection?.close();
  });

  it("blocks lazy raw postgres.js queries across stale and overlapping frames while preserving Drizzle lazy behavior", async () => {
    expect(await runLazyPostgresProbe(manager)).toEqual({
      childLazy: "STALE_HANDLE",
      childTagged: "STALE_HANDLE",
      childExec: "STALE_HANDLE",
      childForEach: "STALE_HANDLE",
      childCursorIter: "STALE_HANDLE",
      childCursorCb: "STALE_HANDLE",
      childReadable: "STALE_HANDLE",
      childDrizzle: "STALE_HANDLE",
      parentLazy: "OVERLAPPING_SCOPE",
      parentDrizzle: "OVERLAPPING_SCOPE",
      validDrizzleMarker: "qa-ambient",
    });
  });

  it("closes root handle before rollback settles and aborts paused detached setup without extra marker SQL", async () => {
    expect(await runLifecycleProbe(connection.sql)).toEqual({
      staleQueryCode: "STALE_HANDLE",
      staleAccessorCode: "STALE_HANDLE",
      primaryPreserved: true,
      outerCode: "OVERLAPPING_SCOPE",
      detachedCode: "STALE_HANDLE",
      detachedWorkRan: false,
      setConfigAfterClose: false,
    });
  });

  it("poisons and rolls back a real PG17 write when restore rejects with undefined", async () => {
    await connection.sql`create temp table if not exists p2a1_undef_restore (id text primary key)`;
    await connection.sql`truncate p2a1_undef_restore`;
    const faultSql = createUndefinedRestoreFaultSql(connection.sql, "qa-ambient");
    const faultManager = new DrizzleTransactionManager({ sql: faultSql });

    const txErr = await captureRejection(() =>
      faultManager.withinTransaction(async (tx) => {
        await tx.query(PRIOR_SQL);
        await tx.withOperationScope("inventory.release", async (child) => {
          await child.query("insert into p2a1_undef_restore values ('row-1')");
        });
        return "should-not-commit";
      }),
    );
    const rows = await connection.sql`select count(*)::int as n from p2a1_undef_restore`;
    expect({ code: scopeCodeOf(txErr), count: rows[0]?.n }).toEqual({ code: "CLEANUP_FAILED", count: 0 });
  });

  it("preserves live 3F000 SQLSTATE, avoids commit mislabeling, and restores markers on look-alike app errors", async () => {
    expect(await runSqlStateAndLookAlikeProbe(manager)).toEqual({
      drizzle3fCause: "3F000",
      drizzle3fExtracted: "3F000",
      drizzle3fIsPg: true,
      swallowedIsCommit: false,
      swallowedCode: "3F000",
      lookAlikePreserved: true,
      restoredMarker: "qa-ambient",
    });
  });

  it("closes external fixture context with its callback and rejects closed managed contexts in getInternalTransactionHandle", async () => {
    let closedManaged!: TransactionContext;
    await manager.withinTransaction((tx) => { closedManaged = tx; return Promise.resolve(); });
    const closedAccessorCode = scopeCodeOf(await captureRejection(() => Promise.resolve().then(() => getInternalTransactionHandle(closedManaged))));

    let capturedFixture!: TransactionContext;
    let staleInsideBegin: string | undefined;
    let staleAccessorAfterScope: string | undefined;
    await connection.sql.begin(async (tx) => {
      await withTransactionContext(tx, connection.sql.options, async (ctx) => {
        capturedFixture = ctx;
        await ctx.query("select 1 as ok");
      });
      staleInsideBegin = scopeCodeOf(await captureRejection(() => capturedFixture.query("select 123 as stale_inside")));
      staleAccessorAfterScope = scopeCodeOf(await captureRejection(() => Promise.resolve().then(() => getInternalTransactionHandle(capturedFixture))));
    });
    const staleAfterBegin = scopeCodeOf(await captureRejection(() => capturedFixture.query("select 123 as stale_after")));

    expect({
      closedAccessorCode,
      staleInsideBegin,
      staleAccessorAfterScope,
      staleAfterBegin,
    }).toEqual({
      closedAccessorCode: "STALE_HANDLE",
      staleInsideBegin: "STALE_HANDLE",
      staleAccessorAfterScope: "STALE_HANDLE",
      staleAfterBegin: "STALE_HANDLE",
    });
  });

  it("blocks detached scope callback on PG17 when root settles between marker write completion and callback handoff", async () => {
    expect(await runHandoffRacePostgresProbe(connection.sql, "resolve")).toEqual({
      outerCode: "OVERLAPPING_SCOPE",
      primaryPreserved: false,
      detachedCode: "STALE_HANDLE",
      detachedWorkRan: false,
      detachedWorkRanAtRootClose: false,
      rootHandleBeforeSettle: "OVERLAPPING_SCOPE",
      rootHandleAfterSettle: "STALE_HANDLE",
      setConfigCalls: 1,
      afterMarker: "",
    });
  });

  it("blocks detached scope callback on PG17 at handoff while preserving explicit primary root callback error", async () => {
    expect(await runHandoffRacePostgresProbe(connection.sql, "reject")).toEqual({
      outerCode: undefined,
      primaryPreserved: true,
      detachedCode: "STALE_HANDLE",
      detachedWorkRan: false,
      detachedWorkRanAtRootClose: false,
      rootHandleBeforeSettle: "OVERLAPPING_SCOPE",
      rootHandleAfterSettle: "STALE_HANDLE",
      setConfigCalls: 1,
      afterMarker: "",
    });
  });
});
