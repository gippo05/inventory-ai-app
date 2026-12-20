import postgres from "postgres";
import { describe, expect, it } from "vitest";

import { asProductId } from "../../src/modules/catalog";
import { TransactionBoundInventoryReturnWriterFactory } from "../../src/modules/inventory";
import { DrizzleReturnRepository, DrizzleSalesRepository, INSPECT_RETURN_OPERATION_NAMESPACE, SalesRepositoryError, asOrderId } from "../../src/modules/sales";
import { asActorId, asBusinessId, asLocationId, asMembershipId } from "../../src/shared/primitives/identifiers";
import { TransactionScopeError, type TransactionContext } from "../../src/shared/primitives/transaction";

const actorId = asActorId("00000000-0000-4000-8000-000000000101");
const businessId = asBusinessId("00000000-0000-4000-8000-000000000102");
const locationId = asLocationId("00000000-0000-4000-8000-000000000103");
const membershipId = asMembershipId("00000000-0000-4000-8000-000000000104");
const orderId = asOrderId("00000000-0000-4000-8000-000000000105");
const orderItemId = "00000000-0000-4000-8000-000000000106";
const returnId = "00000000-0000-4000-8000-000000000107";
const returnItemId = "00000000-0000-4000-8000-000000000108";
const productA = asProductId("00000000-0000-4000-8000-000000000110");
const managerContext = { actorId, businessId, locationId, membershipId, role: "MANAGER" as const };
const unused = () => Promise.reject(new Error("Unused"));

type RawHistoricalComponentsInput =
  | null
  | undefined
  | string
  | readonly (null | { readonly productId: string; readonly requiredQuantity: string | number })[];

function makePgError(code: string, message: string): postgres.PostgresError {
  return Object.assign(new postgres.PostgresError(message), { code });
}

async function captureError<T>(work: () => Promise<T>): Promise<Error | undefined> {
  try {
    await work();
    return undefined;
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
}

function failingQueryContext(failure: Error): TransactionContext {
  const tx: TransactionContext = {
    kind: "transaction", driver: {}, query: () => Promise.reject(failure),
    withOperationScope: (_operation, work) => work(tx),
  };
  return tx;
}

function contextWithReturnSourceComponents(historicalComponents?: RawHistoricalComponentsInput): TransactionContext {
  const tx: TransactionContext = {
    kind: "transaction", driver: {},
    query: () => Promise.resolve([{
      id: orderItemId, order_id: orderId, target_type: "BUNDLE", target_id: productA, quantity: "2", returned_quantity: "0",
      historical_components: historicalComponents, historical_bundle_source: "ORDER_ITEM_SNAPSHOT",
    }]),
    withOperationScope: (_operation, work) => work(tx),
  };
  return tx;
}

async function captureMappedSalesRepo<T>(work: () => Promise<T>, pgErr: postgres.PostgresError): Promise<readonly [string, boolean]> {
  const caught = await captureError(work);
  expect(caught).toBeInstanceOf(SalesRepositoryError);
  if (!(caught instanceof SalesRepositoryError)) throw new TypeError("Expected SalesRepositoryError");
  return [caught.code, caught.cause === pgErr];
}

function expectSalesRepoErrorCode(caught: Error | undefined): SalesRepositoryError["code"] {
  expect(caught).toBeInstanceOf(SalesRepositoryError);
  if (!(caught instanceof SalesRepositoryError)) throw new TypeError("Expected SalesRepositoryError");
  return caught.code;
}

describe("Return/Sales repository scope propagation, PostgresError causes, and historical component parsing", () => {
  it("rethrows TransactionScopeError across Sales/Return repositories and restockReturned, and preserves PostgresError causes", async () => {
    const scopeErr = new TransactionScopeError("OVERLAPPING_SCOPE", "outer handle misused");
    expect(await captureError(() => new DrizzleSalesRepository(failingQueryContext(scopeErr)).claimIdempotency({
      businessId, operationNamespace: INSPECT_RETURN_OPERATION_NAMESPACE, idempotencyKey: "scope-sales", requestFingerprint: "fp", actorId,
    }))).toBe(scopeErr);
    expect(await captureError(() => new DrizzleReturnRepository(failingQueryContext(scopeErr)).findReturnItem(businessId, locationId, returnId, returnItemId))).toBe(scopeErr);

    const observedReturnPg = await Promise.all(["42501", "23514", "22P02", "23503", "23505", "53300"].map(async (sqlState) => {
      const pgErr = makePgError(sqlState, `return ${sqlState}`);
      const [code, sameCause] = await captureMappedSalesRepo(() => new DrizzleReturnRepository(failingQueryContext(pgErr)).findReturnItem(businessId, locationId, returnId, returnItemId), pgErr);
      return [sqlState, code, sameCause] as const;
    }));
    expect(observedReturnPg).toEqual([
      ["42501", "NOT_AUTHORIZED", true], ["23514", "INVALID_STATE", true], ["22P02", "INVALID_STATE", true],
      ["23503", "INVALID_STATE", true], ["23505", "INVALID_STATE", true], ["53300", "PERSISTENCE_FAILED", true],
    ]);

    const observedSalesPg = await Promise.all(["42501", "23514", "22P02", "23503", "23505"].map(async (sqlState) => {
      const pgErr = makePgError(sqlState, `sales ${sqlState}`);
      const [code, sameCause] = await captureMappedSalesRepo(() => new DrizzleSalesRepository(failingQueryContext(pgErr)).claimIdempotency({
        businessId, operationNamespace: INSPECT_RETURN_OPERATION_NAMESPACE, idempotencyKey: `sales-${sqlState}`, requestFingerprint: "fp", actorId,
      }), pgErr);
      return [sqlState, code, sameCause] as const;
    }));
    expect(observedSalesPg).toEqual([
      ["42501", "NOT_AUTHORIZED", true], ["23514", "INVALID_STATE", true], ["22P02", "INVALID_STATE", true],
      ["23503", "INVALID_STATE", true], ["23505", "PERSISTENCE_FAILED", true],
    ]);

    const directWriterFactory = new TransactionBoundInventoryReturnWriterFactory({
      forTransaction: () => ({
        claimIdempotency: unused, completeIdempotency: unused, appendOutboxEvent: unused,
        lockOrCreatePosition: () => Promise.reject(scopeErr), savePosition: unused, appendStockMovement: unused,
      }),
    });
    expect(await captureError(() => directWriterFactory.forTransaction(failingQueryContext(new Error("unused"))).restockReturned({
      executionContext: managerContext, returnId, returnItemId, orderId, orderItemId,
      demands: [{ productId: productA, quantity: BigInt(1) }], historicalBundleSource: null,
      operationNamespace: INSPECT_RETURN_OPERATION_NAMESPACE, idempotencyKey: "direct-scope",
    }))).toBe(scopeErr);
  });

});

describe("DrizzleReturnRepository historical components parsing", () => {
  it("preserves DrizzleReturnRepository historical components parsing, exact bigint bounds, duplicate rejection, and sorting", async () => {
    const nullItems = await new DrizzleReturnRepository(contextWithReturnSourceComponents(null)).listReturnSourceItems(businessId, orderId);
    expect([nullItems[0]?.historicalComponents, nullItems[0]?.historicalBundleSource]).toEqual([null, null]);

    const undefinedItems = await new DrizzleReturnRepository(contextWithReturnSourceComponents()).listReturnSourceItems(businessId, orderId);
    expect(undefinedItems[0]?.historicalComponents).toBeNull();

    const validItems = await new DrizzleReturnRepository(contextWithReturnSourceComponents([
      { productId: "prod-z", requiredQuantity: "9223372036854775807" },
      { productId: "prod-a", requiredQuantity: "01" },
    ])).listReturnSourceItems(businessId, orderId);
    expect(validItems[0]?.historicalComponents).toEqual([
      { productId: "prod-a", requiredQuantity: "01" },
      { productId: "prod-z", requiredQuantity: "9223372036854775807" },
    ]);

    const invalidInputs: readonly RawHistoricalComponentsInput[] = [
      [], "not-an-array", [null], [{ productId: "", requiredQuantity: "1" }], [{ productId: " prod-a ", requiredQuantity: "1" }],
      [{ productId: "prod-a", requiredQuantity: "1" }, { productId: "prod-a", requiredQuantity: "2" }],
      [{ productId: "prod-a", requiredQuantity: 1 }], [{ productId: "prod-a", requiredQuantity: "0" }],
      [{ productId: "prod-a", requiredQuantity: "-1" }], [{ productId: "prod-a", requiredQuantity: "1.5" }],
      [{ productId: "prod-a", requiredQuantity: "9223372036854775808" }],
    ];
    const invalidCodes = await Promise.all(invalidInputs.map(async (invalid) =>
      expectSalesRepoErrorCode(await captureError(() => new DrizzleReturnRepository(contextWithReturnSourceComponents(invalid)).listReturnSourceItems(businessId, orderId))),
    ));
    expect(invalidCodes).toEqual(invalidInputs.map(() => "INVALID_STATE"));
  });
});
