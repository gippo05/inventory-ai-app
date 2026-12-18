import type { Sql, TransactionSql } from "postgres";

import type { DatabaseConnection } from "./client";
import { postgresErrorCode } from "./postgres-error";
import {
  isTransactionOperation,
  TransactionCommitError,
  TransactionScopeError,
  type TransactionCommitErrorReason,
  type TransactionContext,
  type TransactionManager,
  type TransactionOperation,
} from "../../primitives/transaction";
import type { ActorId } from "../../primitives/identifiers";

export type TransactionWork<T> = (context: TransactionContext) => Promise<T>;
export type TransactionDriver = TransactionSql & { options: Sql["options"] };

export interface InternalTransactionHandle {
  readonly driver: TransactionDriver;
  readonly query: TransactionContext["query"];
}

type OperationSetting = "request.inventory_internal_operation" | "request.sales_internal_operation";

const INV_SETTING: OperationSetting = "request.inventory_internal_operation";
const SALES_SETTING: OperationSetting = "request.sales_internal_operation";

const OPERATION_SETTING_MAP = {
  "inventory.adjust-stock": INV_SETTING,
  "inventory.consume": INV_SETTING,
  "inventory.fulfill-available": INV_SETTING,
  "inventory.fulfill-wholesale-reservation": INV_SETTING,
  "inventory.receive-stock": INV_SETTING,
  "inventory.release": INV_SETTING,
  "inventory.release-wholesale-reservation": INV_SETTING,
  "inventory.reserve": INV_SETTING,
  "inventory.reserve-bundle": INV_SETTING,
  "inventory.reserve-wholesale": INV_SETTING,
  "inventory.restock-returned": INV_SETTING,
  "sales.approve-refund": SALES_SETTING,
  "sales.cancel-wholesale-order": SALES_SETTING,
  "sales.complete-physical-sale": SALES_SETTING,
  "sales.create-return": SALES_SETTING,
  "sales.create-wholesale-order": SALES_SETTING,
  "sales.fulfill-wholesale-order": SALES_SETTING,
  "sales.inspect-return": SALES_SETTING,
  "sales.receive-return": SALES_SETTING,
  "sales.record-order-payment": SALES_SETTING,
  "sales.reject-refund": SALES_SETTING,
  "sales.request-refund": SALES_SETTING,
} as const satisfies Record<TransactionOperation, OperationSetting>;

const GUARDED_DRIVER_METHODS = new Set<PropertyKey>(["unsafe", "file", "notify", "savepoint", "prepare"]);
const EAGER_EXECUTION_METHODS = new Set<PropertyKey>(["execute", "forEach", "readable", "writable", "handle"]);

interface ScopeFrame {
  readonly id: number;
  readonly setting: OperationSetting | null;
  readonly operation: TransactionOperation | null;
  previousValue: string;
  markerApplied: boolean;
  closed: boolean;
}

interface TransactionState {
  status: "ACTIVE" | "SETTLING" | "CLOSED";
  nextFrameId: number;
  readonly frames: ScopeFrame[];
  dbAborted: boolean;
  cleanupError: TransactionScopeError | undefined;
}

interface InternalHandleEntry {
  readonly handle: InternalTransactionHandle;
  readonly state: TransactionState;
  readonly frame: ScopeFrame;
}

type RestoreResult = { readonly failed: false } | { readonly failed: true; readonly cause: unknown };

const INTERNAL_HANDLES = new WeakMap<TransactionContext, InternalHandleEntry>();

function markAbortedOnPostgresError(state: TransactionState, error: unknown): void {
  if (postgresErrorCode(error) !== undefined) state.dbAborted = true;
}

function classifyCommitError(sqlState: string | undefined): TransactionCommitErrorReason {
  if (sqlState === "42501") return "NOT_AUTHORIZED";
  if (sqlState === "23514" || sqlState === "23502" || sqlState === "23503" || sqlState === "22P02") return "INVALID_STATE";
  if (sqlState === "23505" || sqlState === "40001" || sqlState === "40P01" || sqlState === "55P03") return "CONFLICT";
  return "PERSISTENCE_FAILED";
}

function assertHandleUsable(state: TransactionState, frame: ScopeFrame): void {
  if (state.status !== "ACTIVE" || frame.closed) {
    throw new TransactionScopeError("STALE_HANDLE", "Transaction handle is no longer active");
  }
  if (state.cleanupError !== undefined) throw state.cleanupError;
  if (state.frames.at(-1) !== frame) {
    throw new TransactionScopeError("OVERLAPPING_SCOPE", "Cannot use outer transaction handle while a nested operation scope is active");
  }
}

function assertSetupFrameUsable(state: TransactionState, childFrame: ScopeFrame): void {
  if (state.status !== "ACTIVE") {
    throw new TransactionScopeError("STALE_HANDLE", "Transaction handle is no longer active");
  }
  if (state.cleanupError !== undefined) throw state.cleanupError;
  if (childFrame.closed) {
    throw new TransactionScopeError("STALE_HANDLE", "Transaction handle is no longer active");
  }
  if (state.frames.at(-1) !== childFrame) {
    throw new TransactionScopeError("OVERLAPPING_SCOPE", "Cannot use outer transaction handle while a nested operation scope is active");
  }
}

function closeTransactionState(state: TransactionState): void {
  state.status = "CLOSED";
  for (const frame of state.frames) frame.closed = true;
}

function closeSetupFrame(state: TransactionState, childFrame: ScopeFrame): void {
  childFrame.closed = true;
  if (state.frames.at(-1) === childFrame) state.frames.pop();
}

function closeAndPopFrom(state: TransactionState, frame: ScopeFrame): void {
  const index = state.frames.indexOf(frame);
  if (index === -1) return;
  for (let i = index; i < state.frames.length; i += 1) state.frames[i]!.closed = true;
  state.frames.splice(index);
}

function isThenable(value: unknown): value is Promise<unknown> {
  return (typeof value === "object" || typeof value === "function") && value !== null && "then" in value && typeof (value as { then?: unknown }).then === "function";
}

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return (
    typeof value === "object"
    && value !== null
    && Symbol.asyncIterator in value
    && typeof (value as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] === "function"
  );
}

function checkUsableOrReject(state: TransactionState, frame: ScopeFrame): Promise<never> | undefined {
  try {
    assertHandleUsable(state, frame);
    return undefined;
  } catch (scopeError) {
    return Promise.reject(scopeError);
  }
}

interface ObservedQueryContext {
  readonly target: Promise<unknown>;
  readonly state: TransactionState;
  readonly frame: ScopeFrame;
}

function createObservedThen(ctx: ObservedQueryContext) {
  return (onOk?: ((v: unknown) => unknown) | null, onFail?: ((r: unknown) => unknown) | null) => {
    const rejected = checkUsableOrReject(ctx.state, ctx.frame);
    if (rejected !== undefined) return rejected.then(onOk ?? undefined, onFail ?? undefined);
    return ctx.target.then(onOk ?? undefined, (err: unknown) => {
      markAbortedOnPostgresError(ctx.state, err);
      if (onFail) return onFail(err);
      throw err;
    });
  };
}

function createObservedCatch(ctx: ObservedQueryContext) {
  const observedThen = createObservedThen(ctx);
  return (onFail?: ((r: unknown) => unknown) | null) => observedThen(undefined, onFail);
}

function createObservedFinally(ctx: ObservedQueryContext) {
  return (onFin?: (() => unknown) | null) => {
    const rejected = checkUsableOrReject(ctx.state, ctx.frame);
    if (rejected !== undefined) return rejected.finally(onFin ?? undefined);
    return ctx.target.then(
      async (v) => { await onFin?.(); return v; },
      async (err: unknown) => { markAbortedOnPostgresError(ctx.state, err); await onFin?.(); throw err; },
    );
  };
}

function wrapCursorIterable(
  iterable: AsyncIterable<unknown>,
  state: TransactionState,
  frame: ScopeFrame,
): AsyncIterable<unknown> {
  return {
    [Symbol.asyncIterator]() {
      const iterator = iterable[Symbol.asyncIterator]();
      return {
        next() {
          const rejected = checkUsableOrReject(state, frame);
          if (rejected !== undefined) return rejected;
          return iterator.next().catch((err: unknown) => {
            markAbortedOnPostgresError(state, err);
            throw err;
          });
        },
        return: iterator.return ? () => iterator.return!() : undefined,
      };
    },
  };
}

function wrapQueryMethod<T extends Promise<unknown>>(
  target: T,
  observedProxy: T,
  prop: PropertyKey,
  fn: (...a: unknown[]) => unknown,
  state: TransactionState,
  frame: ScopeFrame,
) {
  return (...args: unknown[]) => {
    if (EAGER_EXECUTION_METHODS.has(prop)) {
      const rejected = checkUsableOrReject(state, frame);
      if (rejected !== undefined) return rejected;
    }
    const result = fn.apply(target, args);
    if (prop === "execute" || prop === "forEach") {
      target.catch((err: unknown) => markAbortedOnPostgresError(state, err));
    }
    if (result === target) return observedProxy;
    if (prop === "cursor" && isAsyncIterable(result)) return wrapCursorIterable(result, state, frame);
    return isThenable(result) ? observePendingQuery(result, state, frame) : result;
  };
}

function observePendingQuery<T extends Promise<unknown>>(query: T, state: TransactionState, frame: ScopeFrame): T {
  let observedProxy!: T;
  observedProxy = new Proxy(query, {
    get(target, prop) {
      const ctx: ObservedQueryContext = { target, state, frame };
      if (prop === "then") return createObservedThen(ctx);
      if (prop === "catch") return createObservedCatch(ctx);
      if (prop === "finally") return createObservedFinally(ctx);
      const value = Reflect.get(target, prop, target);
      if (typeof value !== "function") return value;
      return wrapQueryMethod(target, observedProxy, prop, value as (...a: unknown[]) => unknown, state, frame);
    },
  });
  return observedProxy;
}

function wrapDriverMethod(target: TransactionDriver, fn: (...a: unknown[]) => unknown, state: TransactionState, frame: ScopeFrame) {
  return (...args: unknown[]) => {
    assertHandleUsable(state, frame);
    const result = fn.apply(target, args);
    return isThenable(result) ? observePendingQuery(result, state, frame) : result;
  };
}

function createDriverProxy(baseDriver: TransactionDriver, state: TransactionState, frame: ScopeFrame): TransactionDriver {
  return new Proxy(baseDriver, {
    apply(target, thisArg, argArray) {
      assertHandleUsable(state, frame);
      const result: unknown = Function.prototype.apply.call(target, thisArg, argArray);
      return isThenable(result) ? observePendingQuery(result, state, frame) : result;
    },
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (GUARDED_DRIVER_METHODS.has(prop) && typeof value === "function") {
        return wrapDriverMethod(target, value as (...a: unknown[]) => unknown, state, frame);
      }
      return value;
    },
  });
}

async function runInternalQuery(
  rawTransaction: TransactionSql,
  state: TransactionState,
  statement: string,
  parameters: readonly unknown[] = [],
): Promise<readonly Record<string, unknown>[]> {
  try {
    // SAFETY: postgres.js unsafe accepts readonly parameters copied into a mutable array.
    const rows = await rawTransaction.unsafe(statement, [...parameters] as never[]);
    return rows as readonly Record<string, unknown>[];
  } catch (error) {
    markAbortedOnPostgresError(state, error);
    throw error;
  }
}

async function setupOperationScope(
  rawTransaction: TransactionSql,
  state: TransactionState,
  childFrame: ScopeFrame,
  setting: OperationSetting,
  operation: TransactionOperation,
): Promise<void> {
  try {
    const rows = await runInternalQuery(rawTransaction, state, "select current_setting($1, true) as value", [setting]);
    assertSetupFrameUsable(state, childFrame);
    const rawPrevious = rows[0]?.value;
    childFrame.previousValue = typeof rawPrevious === "string" ? rawPrevious : "";
    await runInternalQuery(rawTransaction, state, "select set_config($1, $2, true)", [setting, operation]);
    childFrame.markerApplied = true;
    assertSetupFrameUsable(state, childFrame);
  } catch (setupError) {
    closeSetupFrame(state, childFrame);
    throw setupError;
  }
}

async function restoreMarkerIfActive(
  rawTransaction: TransactionSql,
  state: TransactionState,
  childFrame: ScopeFrame,
  setting: OperationSetting,
): Promise<RestoreResult> {
  if (!childFrame.markerApplied || state.dbAborted || state.status !== "ACTIVE") return { failed: false };
  try {
    await runInternalQuery(rawTransaction, state, "select set_config($1, $2, true)", [setting, childFrame.previousValue]);
    return { failed: false };
  } catch (restoreError) {
    if (postgresErrorCode(restoreError) === "25P02") {
      state.dbAborted = true;
      return { failed: false };
    }
    return { failed: true, cause: restoreError };
  }
}

function recordCleanupAndRethrow(
  state: TransactionState,
  cleanupError: TransactionScopeError,
  workThrew: boolean,
  workError: unknown,
): never {
  if (state.cleanupError === undefined) state.cleanupError = cleanupError;
  if (workThrew) throw workError;
  throw cleanupError;
}

async function teardownOperationScope(
  rawTransaction: TransactionSql,
  state: TransactionState,
  childFrame: ScopeFrame,
  setting: OperationSetting,
  operation: TransactionOperation,
  workThrew: boolean,
  workError: unknown,
): Promise<void> {
  childFrame.closed = true;
  if (state.frames.at(-1) !== childFrame) {
    closeAndPopFrom(state, childFrame);
    const leakError = new TransactionScopeError("OVERLAPPING_SCOPE", `Operation scope '${operation}' exited while a nested scope was still active`);
    recordCleanupAndRethrow(state, leakError, workThrew, workError);
  }
  const restore = await restoreMarkerIfActive(rawTransaction, state, childFrame, setting);
  if (state.frames.at(-1) === childFrame) state.frames.pop();
  if (restore.failed) {
    const wrapped = new TransactionScopeError("CLEANUP_FAILED", `Failed to restore operation scope '${operation}'`, { cause: restore.cause });
    recordCleanupAndRethrow(state, wrapped, workThrew, workError);
  }
  if (workThrew) throw workError;
}

async function runOperationScope<T>(
  rawTransaction: TransactionSql,
  baseDriver: TransactionDriver,
  state: TransactionState,
  parentFrame: ScopeFrame,
  operation: TransactionOperation,
  work: (scopedContext: TransactionContext) => Promise<T>,
): Promise<T> {
  if (!isTransactionOperation(operation)) {
    throw new TransactionScopeError("INVALID_OPERATION", `Unsupported transaction operation: ${String(operation)}`);
  }
  assertHandleUsable(state, parentFrame);
  const setting = OPERATION_SETTING_MAP[operation];
  const childFrame: ScopeFrame = { id: ++state.nextFrameId, setting, operation, previousValue: "", markerApplied: false, closed: false };
  state.frames.push(childFrame);
  await setupOperationScope(rawTransaction, state, childFrame, setting, operation);
  try {
    assertSetupFrameUsable(state, childFrame);
  } catch (handoffError) {
    closeSetupFrame(state, childFrame);
    throw handoffError;
  }
  const scopedContext = createContextForFrame(rawTransaction, baseDriver, state, childFrame);
  let workThrew = false;
  let workError: unknown;
  let workResult!: T;
  try {
    workResult = await work(scopedContext);
  } catch (error) {
    workThrew = true;
    workError = error;
  }
  await teardownOperationScope(rawTransaction, state, childFrame, setting, operation, workThrew, workError);
  return workResult;
}

function createContextForFrame(
  rawTransaction: TransactionSql,
  baseDriver: TransactionDriver,
  state: TransactionState,
  frame: ScopeFrame,
): TransactionContext {
  const driverProxy = createDriverProxy(baseDriver, state, frame);
  const query: TransactionContext["query"] = async (statement, parameters) => {
    assertHandleUsable(state, frame);
    return runInternalQuery(rawTransaction, state, statement, parameters ?? []);
  };
  const context: TransactionContext = {
    kind: "transaction",
    driver: driverProxy,
    query,
    withOperationScope: (operation, work) => runOperationScope(rawTransaction, baseDriver, state, frame, operation, work),
  };
  INTERNAL_HANDLES.set(context, { handle: { driver: driverProxy, query }, state, frame });
  return context;
}

function createManagedTransaction(transaction: TransactionSql, parentOptions: Sql["options"]) {
  const baseDriver = Object.assign(transaction, { options: parentOptions });
  const rootFrame: ScopeFrame = { id: 0, setting: null, operation: null, previousValue: "", markerApplied: false, closed: false };
  const state: TransactionState = { status: "ACTIVE", nextFrameId: 0, frames: [rootFrame], dbAborted: false, cleanupError: undefined };
  return { context: createContextForFrame(transaction, baseDriver, state, rootFrame), state };
}

function finalizeActiveTransaction(state: TransactionState, terminalStatus: "SETTLING" | "CLOSED"): void {
  if (state.frames.length > 1) {
    throw new TransactionScopeError("OVERLAPPING_SCOPE", "Transaction callback completed while an operation scope is still active");
  }
  if (state.cleanupError !== undefined) throw state.cleanupError;
  state.status = terminalStatus;
  for (const frame of state.frames) frame.closed = true;
}

async function runManagedCallback<T>(
  transaction: TransactionSql,
  parentOptions: Sql["options"],
  work: TransactionWork<T>,
  terminalStatus: "SETTLING" | "CLOSED",
  onStateCreated?: (state: TransactionState) => void,
): Promise<T> {
  const managed = createManagedTransaction(transaction, parentOptions);
  onStateCreated?.(managed.state);
  let succeeded = false;
  try {
    const result = await work(managed.context);
    finalizeActiveTransaction(managed.state, terminalStatus);
    succeeded = true;
    return result;
  } finally {
    if (!succeeded) closeTransactionState(managed.state);
  }
}

function toTransactionRejection(error: unknown, state: TransactionState | undefined): unknown {
  if (state?.status === "SETTLING" && !state.dbAborted) {
    const sqlState = postgresErrorCode(error);
    return new TransactionCommitError(classifyCommitError(sqlState), "Transaction commit failed", { cause: error, code: sqlState });
  }
  return error;
}

/**
 * Infrastructure-only accessor for the transaction-bound driver and query handle.
 */
export function getInternalTransactionHandle(context: TransactionContext): InternalTransactionHandle {
  const entry = INTERNAL_HANDLES.get(context);
  if (entry === undefined) {
    throw new TransactionScopeError("STALE_HANDLE", "TransactionContext is not bound to an active DrizzleTransactionManager handle");
  }
  assertHandleUsable(entry.state, entry.frame);
  return entry.handle;
}

/**
 * Runs work bound to an existing postgres.js TransactionSql handle inside a
 * managed TransactionContext whose lifetime closes when the callback settles.
 */
export function withTransactionContext<T>(
  transaction: TransactionSql,
  parentOptions: Sql["options"],
  work: TransactionWork<T>,
): Promise<T> {
  return runManagedCallback(transaction, parentOptions, work, "CLOSED");
}

/**
 * Provider-owned PostgreSQL transaction manager enforcing closed operation scopes,
 * driver-level abort observation, stale-handle rejection, and commit error classification.
 */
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

  private async runInTransaction<T>(work: TransactionWork<T>): Promise<T> {
    let state: TransactionState | undefined;
    let result!: T;
    try {
      await this.connection.sql.begin(async (transaction) => {
        result = await runManagedCallback(transaction, this.connection.sql.options, work, "SETTLING", (created) => {
          state = created;
        });
      });
      return result;
    } catch (error) {
      throw toTransactionRejection(error, state);
    } finally {
      if (state !== undefined) closeTransactionState(state);
    }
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
