import postgres, { type Sql, type TransactionSql } from "postgres";
import { describe, expect, it } from "vitest";

import {
  isTransactionOperation,
  TRANSACTION_OPERATIONS,
  TransactionCommitError,
  TransactionScopeError,
  type TransactionContext,
  type TransactionOperation,
} from "../../src/shared/primitives/transaction";
import { isPostgresError, postgresErrorCode } from "../../src/shared/infrastructure/database/postgres-error";
import {
  DrizzleTransactionManager,
  getInternalTransactionHandle,
  type TransactionDriver,
} from "../../src/shared/infrastructure/database/transaction-manager";

interface CyclicCauseError {
  cause?: CyclicCauseError;
}

interface SimulatedPgOptions {
  readonly delayCurrentSettingMs?: boolean;
  readonly deferredCommitError?: Error;
  readonly failNextRestoreError?: Error;
  readonly failNextQueryError?: Error;
}

type FakeQueryRow = {
  readonly value?: string | null;
  readonly set_config?: string;
  readonly ok?: number;
};

interface FakePendingQuery extends Promise<readonly FakeQueryRow[]> {
  values(): FakePendingQuery;
  execute(): FakePendingQuery;
}

const BASE_SQL: Sql = postgres("postgres://127.0.0.1:1/test", { max: 1 });

function unimplementedTxMethod(): Promise<never> {
  return Promise.reject(new Error("unimplemented fake tx method"));
}

const BASE_TX: TransactionSql = Object.assign(
  postgres("postgres://127.0.0.1:1/test", { max: 1 }),
  { savepoint: unimplementedTxMethod, prepare: unimplementedTxMethod },
);

function createFakeTx(
  makeQuery: (statement: string, params?: readonly unknown[]) => FakePendingQuery,
): TransactionSql {
  return new Proxy(BASE_TX, {
    apply: () => makeQuery("tagged"),
    get(_target, prop) {
      if (prop === "unsafe") return (stmt: string, params: readonly unknown[] = []) => makeQuery(stmt, params);
      if (prop === "file") return () => makeQuery("file");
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

function makePgError(code: string, message = `pg-${code}`): postgres.PostgresError {
  const err = new postgres.PostgresError("");
  err.message = message;
  err.code = code;
  err.severity = "ERROR";
  return err;
}

function asInvalidOperation(raw: string): TransactionOperation {
  // SAFETY: Deliberate forged runtime string to verify withOperationScope rejects unknown operations.
  return raw as TransactionOperation;
}

function requirePublicDriver(context: TransactionContext): TransactionDriver {
  const { driver } = context;
  if (driver !== null && driver instanceof Object && "unsafe" in driver) {
    // SAFETY: Verified public context.driver object exposes the postgres.js unsafe method.
    return driver as TransactionDriver;
  }
  throw new Error("Expected public SQL transaction driver");
}

async function captureError<T>(work: () => Promise<T>): Promise<Error | undefined> {
  try {
    await work();
    return undefined;
  } catch (err) {
    if (err instanceof Error) return err;
    throw new Error(`Unexpected non-Error rejection: ${String(err)}`, { cause: err });
  }
}

function expectError(value: Error | undefined): Error {
  expect(value).toBeInstanceOf(Error);
  if (!(value instanceof Error)) throw new TypeError(`Expected Error, got ${String(value)}`);
  return value;
}

function expectScopeError(value: Error | undefined): TransactionScopeError {
  expect(value).toBeInstanceOf(TransactionScopeError);
  if (!(value instanceof TransactionScopeError)) throw new TypeError(`Expected TransactionScopeError, got ${String(value)}`);
  return value;
}

function expectCommitError(value: Error | undefined): TransactionCommitError {
  expect(value).toBeInstanceOf(TransactionCommitError);
  if (!(value instanceof TransactionCommitError)) throw new TypeError(`Expected TransactionCommitError, got ${String(value)}`);
  return value;
}

function expectPgError(value: Error | undefined): postgres.PostgresError {
  expect(value).toBeInstanceOf(postgres.PostgresError);
  if (!(value instanceof postgres.PostgresError)) throw new TypeError(`Expected PostgresError, got ${String(value)}`);
  return value;
}

function runInScope<T>(
  manager: DrizzleTransactionManager,
  operation: TransactionOperation,
  work: (scoped: TransactionContext) => Promise<T>,
): Promise<T> {
  return manager.withinTransaction((tx) => tx.withOperationScope(operation, work));
}

function createHarness(options: SimulatedPgOptions = {}) {
  const settings = new Map<string, string>();
  const statements: string[] = [];
  let committed = false;
  let rolledBack = false;
  let txAborted = false;
  let uncaughtError: unknown;
  let failRestoreOnce = options.failNextRestoreError;
  let failQueryOnce = options.failNextQueryError;
  let releaseGate: (() => void) | undefined;
  const gate = options.delayCurrentSettingMs ? new Promise<void>((resolve) => { releaseGate = resolve; }) : undefined;

  function makeQuery(statement: string, params: readonly unknown[] = []): FakePendingQuery {
    const run = async (): Promise<readonly FakeQueryRow[]> => {
      statements.push(statement);
      if (txAborted) {
        const err = makePgError("25P02", "current transaction is aborted");
        uncaughtError ??= err;
        throw err;
      }
      if (statement.startsWith("select current_setting")) {
        if (gate) await gate;
        return [{ value: settings.get(String(params[0] ?? "")) ?? null }];
      }
      if (statement.startsWith("select set_config")) {
        const key = String(params[0] ?? "");
        const value = String(params[1] ?? "");
        const restoring = value === "" || value.startsWith("ambient-") || value.startsWith("prior-");
        if (restoring && failRestoreOnce !== undefined) {
          const err = failRestoreOnce;
          failRestoreOnce = undefined;
          throw err;
        }
        settings.set(key, value);
        return [{ set_config: value }];
      }
      if (failQueryOnce !== undefined) {
        const err = failQueryOnce;
        failQueryOnce = undefined;
        if (err instanceof postgres.PostgresError) {
          txAborted = true;
          uncaughtError ??= err;
        }
        throw err;
      }
      return [{ ok: 1 }];
    };
    const p: FakePendingQuery = Object.assign(run(), {
      values: () => p,
      execute: () => p,
    });
    return p;
  }

  const fakeTx = createFakeTx(makeQuery);
  const sql = createFakeSql(async (fn) => {
    try {
      const result = await fn(fakeTx);
      if (uncaughtError !== undefined) throw uncaughtError;
      if (options.deferredCommitError !== undefined) throw options.deferredCommitError;
      committed = true;
      return result;
    } catch (error) {
      rolledBack = true;
      if (error instanceof postgres.PostgresError && error.code === "25P02" && uncaughtError !== undefined) {
        throw uncaughtError;
      }
      throw error;
    }
  });

  return {
    manager: new DrizzleTransactionManager({ sql }),
    settings,
    statements,
    isCommitted: () => committed,
    isRolledBack: () => rolledBack,
    releaseGate: () => releaseGate?.(),
  };
}

describe("transaction operation scope primitives and postgres-error", () => {
  it("recognizes all 22 closed operations and rejects arbitrary or non-string inputs", () => {
    expect(TRANSACTION_OPERATIONS).toHaveLength(22);
    for (const op of TRANSACTION_OPERATIONS) expect(isTransactionOperation(op)).toBe(true);
    for (const invalid of ["", "inventory.arbitrary", "request.jwt.claim.sub", "sales.unknown", null, undefined, 42, {}]) {
      expect(isTransactionOperation(invalid)).toBe(false);
    }
  });

  it("extracts SQLSTATE through wrapped non-SQLSTATE causes while rejecting EPIPE and cyclic causes", () => {
    const pgErr = makePgError("23505");
    expect(postgresErrorCode(pgErr)).toBe("23505");
    expect(isPostgresError(pgErr)).toBe(true);

    const wrapped = Object.assign(new Error("repo failed", { cause: pgErr }), { code: "PERSISTENCE_FAILED" });
    expect(postgresErrorCode(wrapped)).toBe("23505");
    expect(isPostgresError(wrapped)).toBe(true);

    const epipe = Object.assign(new Error("write EPIPE"), { code: "EPIPE", errno: "EPIPE" });
    expect(postgresErrorCode(epipe)).toBeUndefined();
    expect(isPostgresError(epipe)).toBe(false);

    expect(isPostgresError(Object.assign(new Error("synthetic"), { code: "50000" }))).toBe(false);

    const cyclicA: CyclicCauseError = {};
    const cyclicB: CyclicCauseError = { cause: cyclicA };
    cyclicA.cause = cyclicB;
    expect(postgresErrorCode(cyclicA)).toBeUndefined();
  });
});

describe("DrizzleTransactionManager operation scope lifecycle", () => {
  it("supports cross-channel and sequential same-channel nesting and restores ambient markers", async () => {
    const h = createHarness();
    h.settings.set("request.sales_internal_operation", "ambient-sales");
    h.settings.set("request.inventory_internal_operation", "ambient-inv");
    const snap = () => [h.settings.get("request.sales_internal_operation"), h.settings.get("request.inventory_internal_operation")] as const;
    const observed: Array<readonly [string | undefined, string | undefined]> = [];

    await h.manager.withinTransaction(async (tx) => {
      await tx.withOperationScope("sales.inspect-return", async (salesTx) => {
        observed.push(snap());
        await salesTx.withOperationScope("inventory.restock-returned", async (invTx) => {
          observed.push(snap());
          await invTx.withOperationScope("inventory.adjust-stock", () => { observed.push(snap()); return Promise.resolve(); });
          observed.push(snap());
        });
        observed.push(snap());
      });
    });

    expect(observed).toEqual([
      ["sales.inspect-return", "ambient-inv"],
      ["sales.inspect-return", "inventory.restock-returned"],
      ["sales.inspect-return", "inventory.adjust-stock"],
      ["sales.inspect-return", "inventory.restock-returned"],
      ["sales.inspect-return", "ambient-inv"],
    ]);
    expect(snap()).toEqual(["ambient-sales", "ambient-inv"]);
    expect(h.isCommitted()).toBe(true);
  });

  it("rejects overlapping scopes deterministically during setup race and rejects invalid runtime operations", async () => {
    const h = createHarness({ delayCurrentSettingMs: true });
    await h.manager.withinTransaction(async (tx) => {
      const invalidOp = asInvalidOperation("inventory.forged");
      await expect(tx.withOperationScope(invalidOp, () => Promise.resolve("bad"))).rejects.toMatchObject({ code: "INVALID_OPERATION" });

      const first = tx.withOperationScope("inventory.receive-stock", () => Promise.resolve("first-ok"));
      const second = tx.withOperationScope("inventory.adjust-stock", () => Promise.resolve("overlap"));
      await expect(second).rejects.toMatchObject({ name: "TransactionScopeError", code: "OVERLAPPING_SCOPE" });
      h.releaseGate();
      await expect(first).resolves.toBe("first-ok");
    });
    expect(h.isCommitted()).toBe(true);
  });

  it("enforces stale-handle guards across query, withOperationScope, driver, and infra WeakMap seam", async () => {
    const h = createHarness();
    let leakedChild!: TransactionContext;
    let leakedRoot!: TransactionContext;

    await h.manager.withinTransaction(async (rootTx) => {
      leakedRoot = rootTx;
      const rootInfra = getInternalTransactionHandle(rootTx);

      await rootTx.withOperationScope("inventory.consume", async (childTx) => {
        leakedChild = childTx;
        const childInfra = getInternalTransactionHandle(childTx);
        expect({ rootDriver: rootInfra.driver, childQuery: childInfra.query }).toEqual({
          rootDriver: rootTx.driver,
          childQuery: childTx.query,
        });
        for (const blocked of [() => rootTx.query("select 1"), () => rootInfra.query("select 1")]) {
          await expect(blocked()).rejects.toMatchObject({ code: "OVERLAPPING_SCOPE" });
        }
      });

      for (const staleCall of [
        () => leakedChild.query("select 1"),
        () => leakedChild.withOperationScope("inventory.adjust-stock", () => Promise.resolve(1)),
      ]) {
        await expect(staleCall()).rejects.toMatchObject({ code: "STALE_HANDLE" });
      }
      expect(() => requirePublicDriver(leakedChild).unsafe("select 1")).toThrow(TransactionScopeError);
    });

    await expect(leakedRoot.query("select 1")).rejects.toMatchObject({ code: "STALE_HANDLE" });
    const unbound: TransactionContext = { kind: "transaction", driver: {}, query: () => Promise.resolve([]), withOperationScope: (_o, w) => w(unbound) };
    expect(() => getInternalTransactionHandle(unbound)).toThrow(TransactionScopeError);
  });

  it("restores marker on EPIPE non-DB error and skips unsafe restore on DB abort with opaque error", async () => {
    const h1 = createHarness();
    h1.settings.set("request.inventory_internal_operation", "prior-inv");
    const epipe = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
    await h1.manager.withinTransaction(async (tx) => {
      await expect(tx.withOperationScope("inventory.receive-stock", () => { throw epipe; })).rejects.toBe(epipe);
      expect(h1.settings.get("request.inventory_internal_operation")).toBe("prior-inv");
    });
    expect(h1.isCommitted()).toBe(true);

    const h2 = createHarness({ failNextQueryError: makePgError("23505") });
    await expect(
      runInScope(h2.manager, "inventory.adjust-stock", async (scoped) => {
        const innerErr = await captureError(() => scoped.query("insert into t values (1)"));
        expect(innerErr).toBeInstanceOf(postgres.PostgresError);
        throw new Error("OPAQUE_REPO_ERROR");
      }),
    ).rejects.toThrow("OPAQUE_REPO_ERROR");
    expect(h2.statements.filter((s) => s.startsWith("select set_config"))).toHaveLength(1);
    expect(h2.isRolledBack()).toBe(true);
  });

  it("blocks silent commit on cleanup failure and preserves primary error when work threw", async () => {
    const cases: ReadonlyArray<readonly [string, (tx: TransactionContext) => Promise<string>, string | undefined]> = [
      ["restore-drop", (tx) => tx.withOperationScope("inventory.reserve", () => Promise.resolve("ok")), undefined],
      [
        "restore-secondary",
        async (tx) => {
          const primary = await captureError(() => tx.withOperationScope("inventory.receive-stock", () => { throw new Error("PRIMARY_ERR"); }));
          expect(expectError(primary).message).toBe("PRIMARY_ERR");
          return "attempt-commit";
        },
        "PRIMARY_ERR",
      ],
    ];
    for (const [restoreMsg, body] of cases) {
      const h = createHarness({ failNextRestoreError: new Error(restoreMsg) });
      const err = await captureError(() => h.manager.withinTransaction(body));
      expect(expectScopeError(err).code).toBe("CLEANUP_FAILED");
      expect(h.isCommitted()).toBe(false);
    }
  });

  it("classifies deferred commit failures distinctly from swallowed SQL failures and rejects leaked nested scopes", async () => {
    const matrix: ReadonlyArray<readonly [Error, string, string | undefined]> = [
      [makePgError("42501"), "NOT_AUTHORIZED", "42501"],
      [makePgError("23514"), "INVALID_STATE", "23514"],
      [makePgError("23505"), "CONFLICT", "23505"],
      [makePgError("40001"), "CONFLICT", "40001"],
      [new Error("socket closed"), "PERSISTENCE_FAILED", undefined],
    ];
    for (const [cause, reason, code] of matrix) {
      const h = createHarness({ deferredCommitError: cause });
      const err = await captureError(() => runInScope(h.manager, "sales.complete-physical-sale", () => Promise.resolve("ok")));
      const commitErr = expectCommitError(err);
      expect({ phase: commitErr.phase, reason: commitErr.reason, code: commitErr.code }).toEqual({
        phase: "commit",
        reason,
        code,
      });
      expect(commitErr.cause).toBe(cause);
    }

    const hSwallow = createHarness({ failNextQueryError: makePgError("23505") });
    const swallowedErr = await captureError(() =>
      hSwallow.manager.withinTransaction(async (tx) => {
        await tx.withOperationScope("inventory.receive-stock", async (scoped) => {
          const dbErr = await captureError(() => scoped.query("insert into t values (1)"));
          expect(dbErr).toBeInstanceOf(postgres.PostgresError);
        });
        return "swallowed";
      }),
    );
    expect(swallowedErr).not.toBeInstanceOf(TransactionCommitError);
    expect(expectPgError(swallowedErr).code).toBe("23505");

    const hLeak = createHarness({ delayCurrentSettingMs: true });
    let releaseInner: (() => void) | undefined;
    const innerHold = new Promise<void>((resolve) => { releaseInner = resolve; });
    let leakedWork: Promise<string> | undefined;
    const txRun = captureError(() =>
      runInScope(hLeak.manager, "sales.inspect-return", (salesTx) => {
        leakedWork = salesTx.withOperationScope("inventory.restock-returned", async () => {
          await innerHold;
          return "late";
        });
        return Promise.resolve("early-exit");
      }),
    );
    hLeak.releaseGate();
    const leakErr = await txRun;
    releaseInner?.();
    expect(expectScopeError(leakErr).code).toBe("OVERLAPPING_SCOPE");
    await expect(leakedWork).rejects.toMatchObject({ code: "OVERLAPPING_SCOPE" });
    expect(hLeak.isCommitted()).toBe(false);
  });
});
