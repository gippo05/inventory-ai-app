import postgres, { type Sql, type TransactionSql } from "postgres";
import { describe, expect, it } from "vitest";

import {
  TransactionCommitError,
  TransactionScopeError,
  type TransactionContext,
} from "../../src/shared/primitives/transaction";
import { isPostgresError, postgresErrorCode } from "../../src/shared/infrastructure/database/postgres-error";
import {
  DrizzleTransactionManager,
  getInternalTransactionHandle,
  withTransactionContext,
  type TransactionDriver,
} from "../../src/shared/infrastructure/database/transaction-manager";

type FakeRow = {
  readonly statement?: string;
  readonly value?: string | null;
  readonly set_config?: string;
  readonly ok?: number;
};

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

const BASE_SQL: Sql = postgres("postgres://127.0.0.1:1/test", { max: 1 });

function unimplementedTxMethod(): Promise<never> {
  return Promise.reject(new Error("unimplemented fake tx method"));
}

const BASE_TX: TransactionSql = Object.assign(
  postgres("postgres://127.0.0.1:1/test", { max: 1 }),
  { savepoint: unimplementedTxMethod, prepare: unimplementedTxMethod },
);

function createFakeTx<TQuery>(handlers: {
  readonly tagged: () => TQuery;
  readonly unsafe: (stmt: string, params?: readonly unknown[]) => TQuery;
  readonly file: () => TQuery;
}): TransactionSql {
  return new Proxy(BASE_TX, {
    apply: () => handlers.tagged(),
    get(_target, prop) {
      if (prop === "unsafe") return handlers.unsafe;
      if (prop === "file") return handlers.file;
      if (prop === "options") return BASE_SQL.options;
    },
    set: () => true,
  });
}

function createFakeSql(begin: <T>(fn: (tx: TransactionSql) => Promise<T>) => Promise<T>): Sql {
  return new Proxy(BASE_SQL, {
    get(target, prop) {
      if (prop === "begin") return begin;
      if (prop === "options") return target.options;
    },
  });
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
  return error instanceof TransactionScopeError ? error.code : undefined;
}

function makePgError(code: string, message = `pg-${code}`): postgres.PostgresError {
  const err = new postgres.PostgresError("");
  err.message = message;
  err.code = code;
  err.severity = "ERROR";
  return err;
}

interface FakeLazyQuery {
  then<TResult1 = readonly FakeRow[], TResult2 = never>(
    onfulfilled?: ((value: readonly FakeRow[]) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: Error) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2>;
  catch<TResult = never>(
    onrejected?: ((reason: Error) => TResult | PromiseLike<TResult>) | null,
  ): Promise<readonly FakeRow[] | TResult>;
  finally(onfinally?: (() => void) | null): Promise<readonly FakeRow[]>;
  execute(): FakeLazyQuery;
  forEach(fn: (row: FakeRow) => void): Promise<void>;
  readable(): Promise<readonly FakeRow[]>;
  writable(): Promise<readonly FakeRow[]>;
  values(): FakeLazyQuery;
  cursor(): AsyncIterable<readonly FakeRow[]>;
}

type LazyUnsafeQuery = ReturnType<TransactionSql["unsafe"]>;

interface StaleScopeHandles {
  awaitQuery?: ReturnType<LazyUnsafeQuery["values"]>;
  exec?: LazyUnsafeQuery;
  forEach?: LazyUnsafeQuery;
  cursor?: AsyncIterable<readonly postgres.Row[]>;
  readable?: LazyUnsafeQuery;
  writable?: LazyUnsafeQuery;
}

const THEN_KEY = "then" as const;

function createLazyQuery(statement: string, log: string[]): FakeLazyQuery {
  let ran = false;
  const run = (): Promise<readonly FakeRow[]> => {
    if (!ran) {
      ran = true;
      log.push(statement);
    }
    return Promise.resolve([{ statement }]);
  };
  const query: FakeLazyQuery = {
    [THEN_KEY](ok, fail) {
      return run().then(ok, fail);
    },
    catch(fail) {
      return run().catch(fail);
    },
    finally(fin) {
      return run().finally(fin);
    },
    execute: () => {
      void run();
      return query;
    },
    forEach: async (fn: (row: FakeRow) => void) => {
      const rows = await run();
      for (const row of rows) fn(row);
    },
    readable: () => run(),
    writable: () => run(),
    values: () => query,
    cursor: () => ({
      [Symbol.asyncIterator]: () => ({
        next: () => run().then((rows) => ({ value: rows, done: false })),
      }),
    }),
  };
  return query;
}

function createLazyDriverManager() {
  const executed: string[] = [];
  const fakeTx = createFakeTx({
    tagged: () => createLazyQuery("tagged", executed),
    unsafe: (stmt: string) => createLazyQuery(stmt, executed),
    file: () => createLazyQuery("file", executed),
  });
  const sql = createFakeSql((fn) => fn(fakeTx));
  return { manager: new DrizzleTransactionManager({ sql }), executed };
}

function requirePublicLazyDriver(context: TransactionContext): TransactionDriver {
  if (!(context.driver instanceof Object && "unsafe" in context.driver)) throw new Error("Expected public lazy transaction driver");
  // SAFETY: Verified public context.driver object exposes the scoped TransactionDriver unsafe method.
  return context.driver as TransactionDriver;
}

async function runLazyDriverProbe() {
  const { manager, executed } = createLazyDriverManager();
  const codes: Record<string, string | undefined> = {};
  await manager.withinTransaction(async (tx) => {
    const stale: StaleScopeHandles = {};

    await tx.withOperationScope("inventory.release", (child) => {
      const drv = requirePublicLazyDriver(child);
      stale.awaitQuery = drv.unsafe("stale-then").values();
      stale.exec = drv.unsafe("stale-exec");
      stale.forEach = drv.unsafe("stale-foreach");
      stale.cursor = drv.unsafe("stale-cursor").cursor();
      stale.readable = drv.unsafe("stale-readable");
      stale.writable = drv.unsafe("stale-writable");
      return Promise.resolve();
    });

    const parentLazy = requirePublicLazyDriver(tx).unsafe("overlap-then");
    await tx.withOperationScope("inventory.reserve", async () => {
      codes.overlap = scopeCodeOf(await captureRejection(() => Promise.resolve(parentLazy)));
    });

    codes.awaitQuery = scopeCodeOf(await captureRejection(() => Promise.resolve(stale.awaitQuery)));
    codes.exec = scopeCodeOf(await captureRejection(() => Promise.resolve(stale.exec!.execute())));
    codes.forEach = scopeCodeOf(await captureRejection(() => Promise.resolve(stale.forEach!.forEach(() => {}))));
    codes.cursor = scopeCodeOf(await captureRejection(() => stale.cursor![Symbol.asyncIterator]().next()));
    codes.readable = scopeCodeOf(await captureRejection(() => stale.readable!.readable()));
    codes.writable = scopeCodeOf(await captureRejection(() => stale.writable!.writable()));
  });
  return { codes, leakedSql: executed.filter((s) => s.startsWith("stale-") || s.startsWith("overlap-")) };
}

interface MockDriverOptions {
  readonly delayRollback?: { readonly started: Deferred; readonly release: Deferred };
  readonly pauseCurrentSetting?: { readonly started: Deferred; readonly release: Deferred };
  readonly holdSetConfigResult?: {
    readonly ready: Deferred<readonly FakeRow[]>;
    readonly result: Deferred<readonly FakeRow[]>;
  };
  readonly failRestoreWithUndefined?: boolean;
  readonly failQueryOnce?: Error;
}

function wrapHeldSetConfig(
  execUnsafe: (stmt: string, params?: readonly unknown[]) => Promise<readonly FakeRow[]>,
  settings: Map<string, string>,
  statements: string[],
  hold: MockDriverOptions["holdSetConfigResult"],
) {
  let held = false;
  return (stmt: string, params: readonly unknown[] = []) => {
    if (hold && !held && stmt.includes("set_config")) {
      held = true;
      statements.push(stmt);
      const value = String(params[1] ?? "");
      settings.set(String(params[0] ?? ""), value);
      hold.ready.resolve([{ set_config: value }]);
      return hold.result.promise;
    }
    return execUnsafe(stmt, params);
  };
}

function createMockDriverManager(options: MockDriverOptions = {}) {
  const settings = new Map<string, string>();
  const statements: string[] = [];
  let committed = false;
  let uncaught: unknown;
  let failQuery = options.failQueryOnce;

  const execUnsafe = async (stmt: string, params: readonly unknown[] = []): Promise<readonly FakeRow[]> => {
    statements.push(stmt);
    if (stmt.includes("current_setting")) {
      if (options.pauseCurrentSetting) {
        options.pauseCurrentSetting.started.resolve();
        await options.pauseCurrentSetting.release.promise;
      }
      return [{ value: settings.get(String(params[0] ?? "")) ?? null }];
    }
    if (stmt.includes("set_config")) {
      const value = String(params[1] ?? "");
      if (options.failRestoreWithUndefined && value === "prior-marker") throw undefined;
      settings.set(String(params[0] ?? ""), value);
      return [{ set_config: value }];
    }
    if (failQuery !== undefined) {
      const err = failQuery;
      failQuery = undefined;
      if (err instanceof postgres.PostgresError) uncaught ??= err;
      throw err;
    }
    return [{ ok: 1 }];
  };

  const unsafe = wrapHeldSetConfig(execUnsafe, settings, statements, options.holdSetConfigResult);
  const fakeTx = createFakeTx({ tagged: () => execUnsafe("tagged"), unsafe, file: () => execUnsafe("file") });
  const sql = createFakeSql(async (fn) => {
    try {
      const res = await fn(fakeTx);
      if (uncaught !== undefined) throw uncaught;
      committed = true;
      return res;
    } catch (err) {
      if (options.delayRollback) {
        options.delayRollback.started.resolve();
        await options.delayRollback.release.promise;
      }
      throw err;
    }
  });

  return { manager: new DrizzleTransactionManager({ sql }), settings, statements, isCommitted: () => committed };
}

async function runHandoffRace(rootMode: "resolve" | "reject") {
  const ready = createDeferred<readonly FakeRow[]>();
  const markerResult = createDeferred<readonly FakeRow[]>();
  const rootDone = createDeferred<string>();
  const primary = new Error("root-primary-handoff-error");
  const { manager, statements, isCommitted } = createMockDriverManager({
    holdSetConfigResult: { ready, result: markerResult },
  });

  let capturedRoot!: TransactionContext;
  let detached!: Promise<Error | undefined>;
  let detachedWorkRan = false;
  let rootHandleBeforeSettle: string | undefined;
  let rootHandleAfterSettle: string | undefined;
  let detachedWorkRanAtRootClose = false;

  const outerPromise = captureRejection(() =>
    manager.withinTransaction((tx) => {
      capturedRoot = tx;
      detached = captureRejection(() =>
        tx.withOperationScope("inventory.release", () => {
          detachedWorkRan = true;
          return Promise.resolve("should-not-run");
        }),
      );
      return rootDone.promise;
    }),
  );

  const markerRows = await ready.promise;
  markerResult.resolve(markerRows);
  queueMicrotask(() => {
    rootHandleBeforeSettle = scopeCodeSync(() => getInternalTransactionHandle(capturedRoot));
    if (rootMode === "resolve") rootDone.resolve("outer-finished");
    else rootDone.reject(primary);
    queueMicrotask(() => {
      rootHandleAfterSettle = scopeCodeSync(() => getInternalTransactionHandle(capturedRoot));
      detachedWorkRanAtRootClose = detachedWorkRan;
    });
  });

  const outerErr = await outerPromise;
  const detachedErr = await detached;
  return {
    outerCode: scopeCodeOf(outerErr),
    primaryPreserved: outerErr === primary,
    detachedCode: scopeCodeOf(detachedErr),
    detachedWorkRan,
    detachedWorkRanAtRootClose,
    rootHandleBeforeSettle,
    rootHandleAfterSettle,
    setConfigCalls: statements.filter((s) => s.includes("set_config")).length,
    committed: isCommitted(),
  };
}

describe("Phase 2A.1 QA remediation regressions (unit)", () => {
  it("guards lazy raw driver execution entry points in stale and overlapping frames", async () => {
    const result = await runLazyDriverProbe();
    expect(result).toEqual({
      codes: {
        overlap: "OVERLAPPING_SCOPE",
        awaitQuery: "STALE_HANDLE",
        exec: "STALE_HANDLE",
        forEach: "STALE_HANDLE",
        cursor: "STALE_HANDLE",
        readable: "STALE_HANDLE",
        writable: "STALE_HANDLE",
      },
      leakedSql: [],
    });
  });

  it("closes root handle once callback rejects while rollback is still pending", async () => {
    const started = createDeferred();
    const release = createDeferred();
    const { manager } = createMockDriverManager({ delayRollback: { started, release } });
    const primary = new Error("root-callback-rejected");
    let capturedRoot!: TransactionContext;
    const pending = captureRejection(() =>
      manager.withinTransaction((tx) => {
        capturedRoot = tx;
        return Promise.resolve().then(() => {
          throw primary;
        });
      }),
    );

    await started.promise;
    const queryCode = scopeCodeOf(await captureRejection(() => capturedRoot.query("select 1")));
    const accessorCode = scopeCodeOf(await captureRejection(() => Promise.resolve().then(() => getInternalTransactionHandle(capturedRoot))));
    release.resolve();
    expect({ queryCode, accessorCode, sameError: (await pending) === primary }).toEqual({
      queryCode: "STALE_HANDLE",
      accessorCode: "STALE_HANDLE",
      sameError: true,
    });
  });

  it("stops paused detached scope setup from running marker SQL or work after outer settlement", async () => {
    const started = createDeferred();
    const release = createDeferred();
    const { manager, statements } = createMockDriverManager({ pauseCurrentSetting: { started, release } });
    let detachedWorkRan = false;
    let detachedPromise!: Promise<Error | undefined>;

    const outerErr = await captureRejection(() =>
      manager.withinTransaction(async (tx) => {
        detachedPromise = captureRejection(() =>
          tx.withOperationScope("inventory.release", () => {
            detachedWorkRan = true;
            return Promise.resolve("should-not-run");
          }),
        );
        await started.promise;
        return "outer-finished";
      }),
    );

    release.resolve();
    expect({
      outerCode: scopeCodeOf(outerErr),
      detachedCode: scopeCodeOf(await detachedPromise),
      detachedWorkRan,
      setConfigCalls: statements.filter((s) => s.includes("set_config")).length,
    }).toEqual({ outerCode: "OVERLAPPING_SCOPE", detachedCode: "STALE_HANDLE", detachedWorkRan: false, setConfigCalls: 0 });
  });

  it("poisons and rolls back transaction when restore rejects with undefined", async () => {
    const { manager, settings, isCommitted } = createMockDriverManager({ failRestoreWithUndefined: true });
    settings.set("request.inventory_internal_operation", "prior-marker");
    const err = await captureRejection(() =>
      manager.withinTransaction(async (tx) => {
        await tx.withOperationScope("inventory.release", () => Promise.resolve("ok"));
        return "attempt-commit";
      }),
    );
    expect({ code: scopeCodeOf(err), committed: isCommitted() }).toEqual({ code: "CLEANUP_FAILED", committed: false });
  });

  it("retains 3F000 SQLSTATE, does not mislabel statement-side 3F000 as commit, and tracks abort only from bound driver", async () => {
    const pg3f = makePgError("3F000", "schema does not exist");
    const wrapped3f = new Error("drizzle wrapper", { cause: pg3f });
    const h3f = createMockDriverManager({ failQueryOnce: pg3f });
    const swallowed3f = await captureRejection(() =>
      h3f.manager.withinTransaction(async (tx) => {
        await captureRejection(() => tx.query("create table nonexistent.t (id int)"));
        return "swallowed";
      }),
    );
    const hApp = createMockDriverManager();
    hApp.settings.set("request.inventory_internal_operation", "qa-ambient");
    const lookAlike = Object.assign(new Error("app-lookalike"), { name: "PostgresError", severity: "ERROR", code: "23505" });
    const unboundPgErr = makePgError("23505", "foreign-connection-error");
    let lookAlikeCaught: Error | undefined;
    let unboundPgCaught: Error | undefined;
    await hApp.manager.withinTransaction(async (tx) => {
      lookAlikeCaught = await captureRejection(() => tx.withOperationScope("inventory.release", () => { throw lookAlike; }));
      unboundPgCaught = await captureRejection(() => tx.withOperationScope("inventory.reserve", () => { throw unboundPgErr; }));
    });
    expect({
      direct3f: postgresErrorCode(pg3f),
      wrapped3f: postgresErrorCode(wrapped3f),
      isPg3f: isPostgresError(wrapped3f),
      lookAlikeIsPg: isPostgresError(lookAlike),
      swallowedIsCommit: swallowed3f instanceof TransactionCommitError,
      swallowedSame: swallowed3f === pg3f,
      lookAlikeSame: lookAlikeCaught === lookAlike,
      unboundPgSame: unboundPgCaught === unboundPgErr,
      restored: hApp.settings.get("request.inventory_internal_operation"),
      committed: hApp.isCommitted(),
    }).toEqual({
      direct3f: "3F000",
      wrapped3f: "3F000",
      isPg3f: true,
      lookAlikeIsPg: false,
      swallowedIsCommit: false,
      swallowedSame: true,
      lookAlikeSame: true,
      unboundPgSame: true,
      restored: "qa-ambient",
      committed: true,
    });
  });

  it("rejects closed contexts in getInternalTransactionHandle and exposes scoped external fixture API", async () => {
    const { manager } = createMockDriverManager();
    let capturedRoot!: TransactionContext;
    let closedChildCode: string | undefined;
    await manager.withinTransaction(async (tx) => {
      capturedRoot = tx;
      let capturedChild!: TransactionContext;
      await tx.withOperationScope("inventory.release", (child) => { capturedChild = child; return Promise.resolve(); });
      closedChildCode = scopeCodeOf(await captureRejection(() => Promise.resolve().then(() => getInternalTransactionHandle(capturedChild))));
    });
    const closedRootCode = scopeCodeOf(await captureRejection(() => Promise.resolve().then(() => getInternalTransactionHandle(capturedRoot))));
    let capturedFixture!: TransactionContext;
    const rawTx = createFakeTx({ tagged: () => Promise.resolve([]), unsafe: () => Promise.resolve([{ ok: 1 }]), file: () => Promise.resolve([]) });
    const fixtureValue = await withTransactionContext(rawTx, BASE_SQL.options, (ctx) => {
      capturedFixture = ctx;
      return ctx.query("select 1");
    });
    const staleFixtureQuery = scopeCodeOf(await captureRejection(() => capturedFixture.query("select 2")));
    const staleFixtureAccessor = scopeCodeOf(await captureRejection(() => Promise.resolve().then(() => getInternalTransactionHandle(capturedFixture))));
    expect({ closedChildCode, closedRootCode, fixtureValue, staleFixtureQuery, staleFixtureAccessor }).toEqual({
      closedChildCode: "STALE_HANDLE",
      closedRootCode: "STALE_HANDLE",
      fixtureValue: [{ ok: 1 }],
      staleFixtureQuery: "STALE_HANDLE",
      staleFixtureAccessor: "STALE_HANDLE",
    });
  });

  it("blocks detached scope callback when root closes between setup completion and callback handoff", async () => {
    expect(await runHandoffRace("resolve")).toEqual({
      outerCode: "OVERLAPPING_SCOPE",
      primaryPreserved: false,
      detachedCode: "STALE_HANDLE",
      detachedWorkRan: false,
      detachedWorkRanAtRootClose: false,
      rootHandleBeforeSettle: "OVERLAPPING_SCOPE",
      rootHandleAfterSettle: "STALE_HANDLE",
      setConfigCalls: 1,
      committed: false,
    });
  });

  it("blocks detached scope callback at handoff while preserving explicit primary root callback error", async () => {
    expect(await runHandoffRace("reject")).toEqual({
      outerCode: undefined,
      primaryPreserved: true,
      detachedCode: "STALE_HANDLE",
      detachedWorkRan: false,
      detachedWorkRanAtRootClose: false,
      rootHandleBeforeSettle: "OVERLAPPING_SCOPE",
      rootHandleAfterSettle: "STALE_HANDLE",
      setConfigCalls: 1,
      committed: false,
    });
  });
});
