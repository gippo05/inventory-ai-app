import { describe, expect, it, vi } from "vitest";
import {
  TransactionBoundInventoryReturnWriterFactory, InventoryRepositoryError,
  DrizzleInventoryRepository,
  asInventoryPositionId, asStockMovementId,
  type InventoryRepository, type RestockReturnedCommand, type AppendStockMovementInput,
} from "../../src/modules/inventory";
import { asProductId } from "../../src/modules/catalog";
import { asActorId, asBusinessId, asLocationId, asMembershipId } from "../../src/shared/primitives/identifiers";
import type { TransactionContext, TransactionQuery } from "../../src/shared/primitives/transaction";

const a = asProductId("11111111-1111-1111-1111-111111111111");
const b = asProductId("22222222-2222-2222-2222-222222222222");
const context = {
  actorId: asActorId("33333333-3333-3333-3333-333333333333"),
  businessId: asBusinessId("44444444-4444-4444-4444-444444444444"),
  locationId: asLocationId("55555555-5555-5555-5555-555555555555"),
  membershipId: asMembershipId("66666666-6666-6666-6666-666666666666"), role: "MANAGER" as const,
};
const command: RestockReturnedCommand = {
  executionContext: context, returnId: "return", returnItemId: "item", orderId: "order", orderItemId: "line",
  historicalBundleSource: "ORDER_ITEM_SNAPSHOT", operationNamespace: "sales.inspect-return", idempotencyKey: "inspection",
  demands: [{ productId: b, quantity: BigInt(4) }, { productId: a, quantity: BigInt(2) }],
};
function setup() {
  let marker = "caller-marker";
  const statements: string[] = [];
  const transaction: TransactionContext = {
    kind: "transaction", driver: {},
    query(statement, parameters) {
      statements.push(statement);
      if (statement.includes("current_setting")) return Promise.resolve([{ value: marker }]);
      if (statement.includes("set_config")) marker = String(parameters?.[1] ?? "");
      return Promise.resolve([]);
    },
    async withOperationScope(operation, work) {
      const rows = await transaction.query("select current_setting($1, true) as value", ["request.inventory_internal_operation"]);
      const previous = String(rows[0]?.value ?? "");
      await transaction.query("select set_config($1, $2, true)", ["request.inventory_internal_operation", operation]);
      let aborted = false;
      try {
        return await work(transaction);
      } catch (error) {
        if (error instanceof InventoryRepositoryError && error.transactionAborted) aborted = true;
        throw error;
      } finally {
        if (!aborted) {
          await transaction.query("select set_config($1, $2, true)", ["request.inventory_internal_operation", previous]);
        }
      }
    },
  };
  const lockOrder: string[] = [];
  const movements: AppendStockMovementInput[] = [];
  const repository: InventoryRepository = {
    claimIdempotency: vi.fn<InventoryRepository["claimIdempotency"]>(),
    completeIdempotency: vi.fn<InventoryRepository["completeIdempotency"]>(),
    appendOutboxEvent: vi.fn<InventoryRepository["appendOutboxEvent"]>(),
    lockOrCreatePosition: vi.fn<InventoryRepository["lockOrCreatePosition"]>((state) => {
      lockOrder.push(state.productId);
      return Promise.resolve({ id: asInventoryPositionId("77777777-7777-7777-7777-777777777777"),
        state: { ...state, onHandQuantity: BigInt(10), reservedQuantity: BigInt(3) } });
    }),
    savePosition: vi.fn<InventoryRepository["savePosition"]>(async () => {}),
    appendStockMovement: vi.fn<InventoryRepository["appendStockMovement"]>((input) => {
      movements.push(input);
      return Promise.resolve(asStockMovementId("88888888-8888-8888-8888-888888888888"));
    }),
  };
  const writer = new TransactionBoundInventoryReturnWriterFactory({ forTransaction: (tx) => {
    expect(tx).toBe(transaction); return repository;
  } }).forTransaction(transaction);
  return { writer, repository, movements, lockOrder, statements, marker: () => marker };
}

describe("transaction-bound Return restock", () => {
  it("maps RETURN_RESTOCK through the Inventory history repository", async () => {
    const businessId = context.businessId;
    const locationId = context.locationId;
    const productId = a;
    const transaction: TransactionContext = {
      kind: "transaction",
      driver: {},
      query: vi.fn<TransactionQuery["query"]>(() => Promise.resolve([{
        id: "88888888-8888-8888-8888-888888888888",
        inventory_position_id: "77777777-7777-7777-7777-777777777777",
        business_id: businessId,
        product_id: productId,
        location_id: locationId,
        movement_type: "RETURN_RESTOCK",
        quantity_delta: BigInt(2),
        on_hand_before: BigInt(10),
        on_hand_after: BigInt(12),
        reserved_after: BigInt(3),
        available_after: BigInt(9),
        actor_id: context.actorId,
        operation_namespace: "sales.inspect-return",
        idempotency_key: "inspection:return-item:product",
        occurred_at: new Date("2026-09-06T00:00:00.000Z"),
      }])),
      withOperationScope: (_operation, work) => work(transaction),
    };

    const movements = await new DrizzleInventoryRepository(transaction).listMovements(businessId, locationId, 10);
    expect(movements[0]?.movementType).toBe("RETURN_RESTOCK");
  });

  it("locks Products deterministically, retains Reserved, and writes exact durable source linkage", async () => {
    const f = setup();
    const result = await f.writer.restockReturned(command);
    expect(f.lockOrder).toEqual([a, b]);
    expect(result.map((item) => item.quantity)).toEqual([BigInt(2), BigInt(4)]);
    expect(f.movements[0]).toMatchObject({
      movementType: "RETURN_RESTOCK", quantityDelta: BigInt(2), onHandBefore: BigInt(10), onHandAfter: BigInt(12),
      reservedAfter: BigInt(3), availableAfter: BigInt(9), sourceReturnId: "return", sourceReturnItemId: "item",
      sourceOrderId: "order", sourceOrderItemId: "line", historicalBundleSource: "ORDER_ITEM_SNAPSHOT",
    });
    expect(f.repository.claimIdempotency).not.toHaveBeenCalled();
    expect(f.repository.completeIdempotency).not.toHaveBeenCalled();
    expect(f.marker()).toBe("caller-marker");
    expect(f.statements.some((statement) => /begin|commit|savepoint/iu.test(statement))).toBe(false);
  });
  it("rejects Cashier before setting markers or touching Inventory", async () => {
    const f = setup();
    await expect(f.writer.restockReturned({ ...command, executionContext: { ...context, role: "CASHIER" } }))
      .rejects.toMatchObject({ code: "NOT_AUTHORIZED" });
    expect(f.statements).toEqual([]);
    expect(f.lockOrder).toEqual([]);
  });
  it.each([BigInt(0), BigInt(-1), BigInt("9223372036854775808")])("rejects invalid quantity %s", async (quantity) => {
    const f = setup();
    await expect(f.writer.restockReturned({ ...command, demands: [{ productId: a, quantity }] }))
      .rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    expect(f.lockOrder).toEqual([]);
  });
  it("restores caller marker on a domain failure before writes", async () => {
    const f = setup();
    vi.mocked(f.repository.lockOrCreatePosition).mockImplementation((state) => Promise.resolve({
      id: asInventoryPositionId("77777777-7777-7777-7777-777777777777"),
      state: { ...state, onHandQuantity: BigInt("9223372036854775807"), reservedQuantity: BigInt(0) },
    }));
    await expect(f.writer.restockReturned(command)).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    expect(f.marker()).toBe("caller-marker");
    expect(f.repository.savePosition).not.toHaveBeenCalled();
  });
  it("preserves aborted-transaction information so caller rollback restores LOCAL markers", async () => {
    const f = setup();
    vi.mocked(f.repository.appendStockMovement).mockRejectedValue(new InventoryRepositoryError("NOT_AUTHORIZED", true));
    await expect(f.writer.restockReturned(command)).rejects.toMatchObject({ code: "NOT_AUTHORIZED", transactionAborted: true });
    expect(f.statements.filter((statement) => statement.includes("set_config"))).toHaveLength(1);
  });
});
