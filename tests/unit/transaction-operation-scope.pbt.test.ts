import postgres, { type Sql, type TransactionSql } from "postgres";
import { describe, expect, it } from "vitest";
import { gen, property } from "@anomaly/tear/pbt";

import {
  TRANSACTION_OPERATIONS,
  TransactionCommitError,
  TransactionScopeError,
  type TransactionContext,
  type TransactionOperation,
} from "../../src/shared/primitives/transaction";
import { DrizzleTransactionManager } from "../../src/shared/infrastructure/database/transaction-manager";

type ScopeStep =
  | { readonly kind: "enter"; readonly op: TransactionOperation; readonly nested: boolean }
  | { readonly kind: "businessError"; readonly op: TransactionOperation; readonly epipe: boolean }
  | { readonly kind: "overlap"; readonly opA: TransactionOperation; readonly opB: TransactionOperation }
  | { readonly kind: "invalidOp"; readonly raw: string }
  | { readonly kind: "staleReuse"; readonly op: TransactionOperation }
  | { readonly kind: "sqlAbort"; readonly op: TransactionOperation; readonly swallow: boolean; readonly code: "23505" | "42501" | "23514" }
  | { readonly kind: "cleanupFail"; readonly op: TransactionOperation; readonly throwPrimary: boolean };

interface ScenarioInput {
  readonly ambientInv: string;
  readonly ambientSales: string;
  readonly deferredCommitCode: "NONE" | "23514" | "42501" | "23505";
  readonly steps: readonly ScopeStep[];
}

interface SimState {
  poisoned: boolean;
  aborted: boolean;
}

const opGen = gen.constantFrom(...TRANSACTION_OPERATIONS);
const stepGen = gen.oneOf(
  gen.record({ kind: gen.constant("enter" as const), op: opGen, nested: gen.bool() }),
  gen.record({ kind: gen.constant("businessError" as const), op: opGen, epipe: gen.bool() }),
  gen.record({ kind: gen.constant("overlap" as const), opA: opGen, opB: opGen }),
  gen.record({ kind: gen.constant("invalidOp" as const), raw: gen.constantFrom("", "inventory.bad", "sales.forged", "request.jwt.claim.sub") }),
  gen.record({ kind: gen.constant("staleReuse" as const), op: opGen }),
  gen.record({ kind: gen.constant("sqlAbort" as const), op: opGen, swallow: gen.bool(), code: gen.constantFrom("23505" as const, "42501" as const, "23514" as const) }),
  gen.record({ kind: gen.constant("cleanupFail" as const), op: opGen, throwPrimary: gen.bool() }),
);

const scenarioGen = gen.record({
  ambientInv: gen.constantFrom("", "ambient-inv-1", "ambient-inv-2"),
  ambientSales: gen.constantFrom("", "ambient-sales-1", "ambient-sales-2"),
  deferredCommitCode: gen.constantFrom("NONE" as const, "23514" as const, "42501" as const, "23505" as const),
  steps: gen.array(stepGen, { minLength: 4, maxLength: 16 }),
});

type SimRow = { readonly value?: string | null; readonly set_config?: string; readonly ok?: number };
interface SimPendingQuery extends Promise<readonly SimRow[]> { values(): SimPendingQuery; execute(): SimPendingQuery }
const BASE_SQL: Sql = postgres("postgres://127.0.0.1:1/test", { max: 1 });
const unimplemented = (): Promise<never> => Promise.reject(new Error("unimplemented"));
const BASE_TX: TransactionSql = Object.assign(postgres("postgres://127.0.0.1:1/test", { max: 1 }), { savepoint: unimplemented, prepare: unimplemented });

function createSimDrivers(
  makeQuery: (statement: string, params?: readonly unknown[]) => SimPendingQuery,
  runBegin: <T>(tx: TransactionSql, fn: (t: TransactionSql) => Promise<T>) => Promise<T>,
): Sql {
  const tx = new Proxy(BASE_TX, {
    apply: () => makeQuery("tagged"),
    get(_target, prop) {
      if (prop === "unsafe") return (stmt: string, params: readonly unknown[] = []) => makeQuery(stmt, params);
      if (prop === "file") return () => makeQuery("file");
      if (prop === "options") return BASE_SQL.options;
    },
    set: () => true,
  });
  return new Proxy(BASE_SQL, {
    get(target, prop) {
      if (prop === "options") return target.options;
      if (prop === "begin") return <T>(fn: (t: TransactionSql) => Promise<T>): Promise<T> => runBegin(tx, fn);
    },
  });
}

function makePgError(code: string): postgres.PostgresError {
  return Object.assign(new postgres.PostgresError(""), { message: `sim-${code}`, code, severity: "ERROR" });
}

function asInvalidOperation(raw: string): TransactionOperation {
  // SAFETY: Deliberate forged runtime string to verify withOperationScope rejects unknown operations.
  return raw as TransactionOperation;
}

async function captureFailure<T>(work: () => Promise<T>): Promise<Error | undefined> {
  try {
    await work();
    return undefined;
  } catch (err) {
    if (err instanceof Error) return err;
    throw new Error(`Unexpected non-Error rejection: ${String(err)}`, { cause: err });
  }
}

function createSimulator(scenario: ScenarioInput) {
  const settings = new Map<string, string>([
    ["request.inventory_internal_operation", scenario.ambientInv],
    ["request.sales_internal_operation", scenario.ambientSales],
  ]);
  let aborted = false;
  let uncaught: unknown;
  let committed = false;
  let unsafeRestores = 0;
  let failNextRestore = false;
  let failNextSqlCode: string | undefined;

  const handleSetConfig = (params: readonly unknown[]) => {
    const key = String(params[0] ?? "");
    const value = String(params[1] ?? "");
    if (failNextRestore && (value === scenario.ambientInv || value === scenario.ambientSales)) {
      failNextRestore = false;
      throw new Error("sim-restore-failure");
    }
    settings.set(key, value);
    return [{ set_config: value }];
  };

  const execStmt = (statement: string, params: readonly unknown[]): Promise<readonly SimRow[]> => {
    if (aborted) {
      if (statement.startsWith("select set_config")) unsafeRestores += 1;
      const err = makePgError("25P02");
      uncaught ??= err;
      return Promise.reject(err);
    }
    if (statement.startsWith("select current_setting")) return Promise.resolve([{ value: settings.get(String(params[0] ?? "")) ?? null }]);
    if (statement.startsWith("select set_config")) return Promise.resolve(handleSetConfig(params));
    if (failNextSqlCode !== undefined) {
      const err = makePgError(failNextSqlCode);
      failNextSqlCode = undefined;
      aborted = true;
      uncaught ??= err;
      return Promise.reject(err);
    }
    return Promise.resolve([{ ok: 1 }]);
  };

  const makeQuery = (statement: string, params: readonly unknown[] = []): SimPendingQuery => {
    const p: SimPendingQuery = Object.assign(execStmt(statement, params), { values: () => p, execute: () => p });
    return p;
  };

  const sql = createSimDrivers(makeQuery, async (tx, fn) => {
    const out = await fn(tx);
    if (uncaught !== undefined) throw uncaught;
    if (scenario.deferredCommitCode !== "NONE") throw makePgError(scenario.deferredCommitCode);
    committed = true;
    return out;
  });

  return {
    sql,
    settings,
    armFailRestore: () => { failNextRestore = true; },
    armFailSql: (code: string) => { failNextSqlCode = code; },
    isCommitted: () => committed,
    unsafeRestores: () => unsafeRestores,
  };
}

type Simulator = ReturnType<typeof createSimulator>;

function assertScopeErrorCode(caught: Error | undefined, expectedCode: string, message: string): void {
  if (!(caught instanceof TransactionScopeError) || caught.code !== expectedCode) {
    throw new Error(`${message} (got ${String(caught)})`);
  }
}

async function runEnterStep(tx: TransactionContext, step: Extract<ScopeStep, { kind: "enter" }>): Promise<void> {
  await tx.withOperationScope(step.op, async (s1) => {
    if (!step.nested) return;
    const innerOp: TransactionOperation = step.op.startsWith("sales.") ? "inventory.restock-returned" : "inventory.adjust-stock";
    await s1.withOperationScope(innerOp, async (s2) => { await s2.query("select 1"); });
  });
}

async function runOverlapStep(tx: TransactionContext, step: Extract<ScopeStep, { kind: "overlap" }>): Promise<void> {
  const [r1, r2] = await Promise.allSettled([
    tx.withOperationScope(step.opA, (s) => s.query("select 1")),
    tx.withOperationScope(step.opB, (s) => s.query("select 1")),
  ]);
  if (r1.status !== "fulfilled" || r2.status !== "rejected") throw new Error("Overlap was not rejected");
  assertScopeErrorCode(r2.reason instanceof Error ? r2.reason : undefined, "OVERLAPPING_SCOPE", "Wrong overlap error");
}

async function runSqlAbortStep(tx: TransactionContext, sim: Simulator, step: Extract<ScopeStep, { kind: "sqlAbort" }>, st: SimState): Promise<void> {
  sim.armFailSql(step.code);
  st.aborted = true;
  const err = await captureFailure(() =>
    tx.withOperationScope(step.op, async (s) => {
      const inner = await captureFailure(() => s.query("insert into t values (1)"));
      if (!step.swallow && inner !== undefined) throw inner;
    }),
  );
  if (!step.swallow && err === undefined) throw new Error("Unswallowed SQL error disappeared");
}

async function runCleanupFailStep(tx: TransactionContext, sim: Simulator, step: Extract<ScopeStep, { kind: "cleanupFail" }>, st: SimState): Promise<void> {
  sim.armFailRestore();
  st.poisoned = true;
  const err = await captureFailure(() =>
    tx.withOperationScope(step.op, () => {
      if (step.throwPrimary) return Promise.reject(new Error("PRIMARY_ERR"));
      return Promise.resolve();
    }),
  );
  if (step.throwPrimary) {
    if (!(err instanceof Error) || err.message !== "PRIMARY_ERR") throw new Error("Cleanup failure masked primary error");
    return;
  }
  assertScopeErrorCode(err, "CLEANUP_FAILED", "Cleanup failure did not reject");
}

async function runStep(tx: TransactionContext, sim: Simulator, step: ScopeStep, st: SimState): Promise<void> {
  if (step.kind === "enter") return runEnterStep(tx, step);
  if (step.kind === "overlap") return runOverlapStep(tx, step);
  if (step.kind === "sqlAbort") return runSqlAbortStep(tx, sim, step, st);
  if (step.kind === "cleanupFail") return runCleanupFailStep(tx, sim, step, st);
  if (step.kind === "businessError") {
    const err = step.epipe ? Object.assign(new Error("EPIPE"), { code: "EPIPE" }) : new Error("DOMAIN_REJECT");
    const caught = await captureFailure(() => tx.withOperationScope(step.op, () => { throw err; }));
    if (caught !== err) throw new Error("Primary business/EPIPE error was masked");
    return;
  }
  if (step.kind === "invalidOp") {
    const bad: TransactionOperation = asInvalidOperation(step.raw);
    const caught = await captureFailure(() => tx.withOperationScope(bad, () => Promise.resolve(1)));
    assertScopeErrorCode(caught, "INVALID_OPERATION", "Invalid op not rejected");
    return;
  }
  let leaked!: TransactionContext;
  await tx.withOperationScope(step.op, (s) => { leaked = s; return Promise.resolve(); });
  const caught = await captureFailure(() => leaked.query("select 1"));
  assertScopeErrorCode(caught, "STALE_HANDLE", "Stale handle not rejected");
}

function assertAmbientUnchanged(scenario: ScenarioInput, sim: Simulator): void {
  if (sim.settings.get("request.inventory_internal_operation") !== scenario.ambientInv) throw new Error("Inventory marker leaked");
  if (sim.settings.get("request.sales_internal_operation") !== scenario.ambientSales) throw new Error("Sales marker leaked");
}

function assertOutcomeInvariants(scenario: ScenarioInput, sim: Simulator, st: SimState, txErr: Error | undefined): void {
  if (sim.unsafeRestores() !== 0) throw new Error("Unsafe restore executed after DB abort");
  if ((st.aborted || st.poisoned) && sim.isCommitted()) throw new Error("Silent commit after abort or cleanup failure");
  if (st.aborted && txErr instanceof TransactionCommitError) throw new Error("In-callback abort misclassified as commit error");
  if (st.aborted || st.poisoned) return;
  if (scenario.deferredCommitCode !== "NONE") {
    if (!(txErr instanceof TransactionCommitError) || txErr.phase !== "commit" || txErr.code !== scenario.deferredCommitCode) {
      throw new Error("Deferred commit failure not classified as TransactionCommitError");
    }
    return;
  }
  if (txErr !== undefined || !sim.isCommitted()) throw new Error("Clean transaction failed unexpectedly");
}

async function executeScenario(scenario: ScenarioInput): Promise<number> {
  const sim = createSimulator(scenario);
  const manager = new DrizzleTransactionManager({ sql: sim.sql });
  const st: SimState = { poisoned: false, aborted: false };
  let executedOps = 0;
  const txErr = await captureFailure(() =>
    manager.withinTransaction(async (tx) => {
      for (const step of scenario.steps) {
        if (st.poisoned || st.aborted) break;
        executedOps += 1;
        await runStep(tx, sim, step, st);
        if (!st.poisoned && !st.aborted) assertAmbientUnchanged(scenario, sim);
      }
    }),
  );
  assertOutcomeInvariants(scenario, sim, st, txErr);
  return executedOps;
}

describe("stateful generative properties for DrizzleTransactionManager operation scopes", () => {
  it("preserves scope invariants across >=10,000 randomized operations over 50 deterministic seeds", async () => {
    let totalOps = 0;
    const seeds = Array.from({ length: 50 }, (_, idx) => 202600 + idx);

    const prop = property(scenarioGen, async (scenario) => {
      totalOps += await executeScenario(scenario);
    });

    for (const seed of seeds) {
      const report = await prop.run({ seed, maxRuns: 80 });
      expect(report.status).toBe("passed");
    }

    expect(totalOps).toBeGreaterThanOrEqual(10_000);
  });
});
