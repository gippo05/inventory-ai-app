import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  asOrderId,
  CreateReturn, ReceiveReturn, InspectReturn, RequestRefund, ApproveRefund, RejectRefund,
  DrizzleReturnRepository, DrizzleReturnRepositoryFactory, DrizzleReturnQueryRepositoryFactory, DrizzleSalesQueryRepositoryFactory,
  DrizzleSalesRepositoryFactory, RecordOrderPayment, SalesOrderQueryService, SalesReturnQueryService,
  type CreateReturnCommand,
  type ReturnRepositoryFactory,
} from "../../src/modules/sales";
import { DrizzleInventoryRepositoryFactory, TransactionBoundInventoryReturnWriterFactory } from "../../src/modules/inventory";
import { InventoryQueryService } from "../../src/modules/inventory";
import type { TransactionContext, TransactionManager } from "../../src/shared/primitives/transaction";
import { ReturnsFixture, php, type ReturnTenant, type TestRole } from "./fixtures/returns-fixture";

const disposition = (result: { returnId: string; returnItemId: string }, sellableQuantity: bigint, unsellableQuantity: bigint, idempotencyKey = randomUUID()) => ({ ...result, sellableQuantity, unsellableQuantity, idempotencyKey });
const expectedRestockMovementCount = (sellable: bigint): number => (sellable === BigInt(0) ? 0 : 1);
const malformedReturnItem = (): CreateReturnCommand["items"][number] => {
  // SAFETY: Deliberate null item to verify runtime validation rejects malformed return command payloads.
  return null as never;
};

type FailingReturnMethod = "appendOutboxEvent" | "createRefund" | "completeIdempotency";

class FailingReturnRepository extends DrizzleReturnRepository {
  constructor(
    tx: TransactionContext,
    private readonly failingMethod: FailingReturnMethod,
    private readonly failureMessage: string,
  ) {
    super(tx);
  }

  override appendOutboxEvent(...args: Parameters<DrizzleReturnRepository["appendOutboxEvent"]>): Promise<void> {
    if (this.failingMethod === "appendOutboxEvent") return Promise.reject(new Error(this.failureMessage));
    return super.appendOutboxEvent(...args);
  }

  override createRefund(...args: Parameters<DrizzleReturnRepository["createRefund"]>): Promise<void> {
    if (this.failingMethod === "createRefund") return Promise.reject(new Error(this.failureMessage));
    return super.createRefund(...args);
  }

  override completeIdempotency(...args: Parameters<DrizzleReturnRepository["completeIdempotency"]>): Promise<void> {
    if (this.failingMethod === "completeIdempotency") return Promise.reject(new Error(this.failureMessage));
    return super.completeIdempotency(...args);
  }
}

const failOutbox = (): ReturnRepositoryFactory => ({
  forTransaction: (tx) => new FailingReturnRepository(tx, "appendOutboxEvent", "Injected outbox failure"),
});
const failRefund = (): ReturnRepositoryFactory => ({
  forTransaction: (tx) => new FailingReturnRepository(tx, "createRefund", "Injected refund failure"),
});
const failIdempotencyCompletion = (): ReturnRepositoryFactory => ({
  forTransaction: (tx) => new FailingReturnRepository(tx, "completeIdempotency", "Injected idempotency completion failure"),
});
describe("Sprint 4 Return, Refund and Restock PostgreSQL invariants", () => {
  const fixture = new ReturnsFixture();
  let tenant: ReturnTenant;
  const repositories = new DrizzleReturnRepositoryFactory();
  const inventory = new TransactionBoundInventoryReturnWriterFactory(new DrizzleInventoryRepositoryFactory());

  function services(role: TestRole = "MANAGER", selected = tenant, transactions: TransactionManager = selected.transactions, repositoryFactory: ReturnRepositoryFactory = repositories) {
    const contexts = { getExecutionContext: () => Promise.resolve(selected.context(role)) };
    const deps = [contexts, transactions, repositoryFactory, inventory] as const;
    return {
      create: new CreateReturn(...deps), receive: new ReceiveReturn(...deps), inspect: new InspectReturn(...deps),
      request: new RequestRefund(...deps), approve: new ApproveRefund(...deps), reject: new RejectRefund(...deps),
    };
  }
  async function recorded(quantity = BigInt(1), bundle = false) {
    const sale = await tenant.sold(quantity, bundle);
    const result = await services("CASHIER").create.execute({ orderId: sale.orderId, items: [{ orderItemId: sale.orderItemId, quantity }], reason: "Customer return", idempotencyKey: randomUUID() });
    return { ...sale, returnId: result.returnId, returnItemId: result.items[0]!.returnItemId, quantity };
  }
  async function received(quantity = BigInt(1), bundle = false) {
    const result = await recorded(quantity, bundle);
    await services("CASHIER").receive.execute({ ...result, idempotencyKey: randomUUID() });
    return result;
  }
  async function refundRequest(orderId: string, amount = BigInt(500), key = randomUUID()) {
    return await services("CASHIER").request.execute({ orderId, amount: php(amount), reason: "Refund requested", idempotencyKey: key });
  }
  async function financial(orderId: string) {
    const rows = await fixture.admin.sql`select
      (select coalesce(sum(amount_minor),0)::text from public.payments where order_id=${orderId}::uuid) as paid,
      (select coalesce(sum(amount_minor),0)::text from public.refunds where order_id=${orderId}::uuid) as refunded`;
    return rows[0]!;
  }
  async function itemState(returnItemId: string) {
    return (await fixture.admin.sql`select * from public.return_items where id=${returnItemId}::uuid`)[0]!;
  }
  async function makeLegacyBundle(sale: { readonly orderId: string; readonly orderItemId: string }, ambiguous = false) {
    await fixture.admin.sql.begin(async (tx) => {
      await tx.unsafe("alter table public.order_items disable trigger order_items_reject_physical_mutation");
      await tx`update public.order_items set bundle_components_snapshot=null where id=${sale.orderItemId}::uuid and order_id=${sale.orderId}::uuid`;
      if (ambiguous) {
        await tx`insert into public.order_items(
          id,business_id,order_id,target_type,target_id,name_snapshot,sku_snapshot,quantity,selected_price_tier,
          base_unit_price_minor,base_unit_price_currency,manual_discount_per_unit_minor,manual_discount_per_unit_currency,
          final_unit_price_minor,final_unit_price_currency,line_total_minor,line_total_currency,created_at
        ) values(
          ${randomUUID()}::uuid,${tenant.businessId}::uuid,${sale.orderId}::uuid,'PRODUCT'::public.order_item_target_type,
          ${tenant.productA}::uuid,'Legacy extra Product','RETURN-A',1,'RETAIL'::public.price_tier,
          1000,'PHP',0,'PHP',1000,'PHP',1000,'PHP',now()
        )`;
      }
      await tx.unsafe("alter table public.order_items enable trigger order_items_reject_physical_mutation");
    });
  }

  beforeAll(() => fixture.start());
  beforeEach(async () => { tenant = await fixture.tenant(); });
  afterAll(() => fixture.close());

  it("records multiple fixed quantities and rejects aggregate over-return without partial residue", async () => {
    const sale = await tenant.sold(BigInt(5));
    const command = { orderId: sale.orderId, items: [{ orderItemId: sale.orderItemId, quantity: BigInt(2) }], reason: "Separate parcels", idempotencyKey: randomUUID() };
    await services("CASHIER").create.execute(command);
    await services().create.execute({ ...command, idempotencyKey: randomUUID() });
    const before = await tenant.counts();
    await expect(services().create.execute({ ...command, idempotencyKey: randomUUID() })).rejects.toThrow("Return workflow failed: OVER_RETURN");
    expect(await tenant.counts()).toEqual(before);
    const remaining = await services().create.execute({ ...command, items: [{ orderItemId: sale.orderItemId, quantity: BigInt(1) }], idempotencyKey: randomUUID() });
    expect(remaining.items[0]!.quantity).toBe("1");
    expect(await tenant.stock()).toMatchObject({ on_hand: "95", available: "95" });
  });

  it("treats Bundle quantity as whole historical units and rejects component-level ReturnItems", async () => {
    const sale = await tenant.sold(BigInt(5), true);
    const first = await services("CASHIER").create.execute({
      orderId: sale.orderId, items: [{ orderItemId: sale.orderItemId, quantity: BigInt(2) }], reason: "Bundle parcel one", idempotencyKey: randomUUID(),
    });
    const second = await services("CASHIER").create.execute({
      orderId: sale.orderId, items: [{ orderItemId: sale.orderItemId, quantity: BigInt(1) }], reason: "Bundle parcel two", idempotencyKey: randomUUID(),
    });
    expect(first.items[0]!.quantity).toBe("2");
    expect(second.items[0]!.quantity).toBe("1");
    const total = await fixture.admin.sql`select coalesce(sum(quantity),0)::text as quantity from public.return_items where order_item_id=${sale.orderItemId}::uuid`;
    expect(total[0]!.quantity).toBe("3");
    await expect(services("CASHIER").create.execute({
      orderId: sale.orderId, items: [{ orderItemId: tenant.productA, quantity: BigInt(1) }], reason: "Component is unsupported", idempotencyKey: randomUUID(),
    })).rejects.toThrow("Return workflow failed: INVALID_STATE");
  });

  it("allows Manager and Owner to record and receive Returns", async () => {
    const sale = await tenant.sold(BigInt(2));
    const manager = await services("MANAGER").create.execute({
      orderId: sale.orderId,
      items: [{ orderItemId: sale.orderItemId, quantity: BigInt(1) }],
      reason: "Manager return",
      idempotencyKey: randomUUID(),
    });
    const owner = await services("OWNER").create.execute({
      orderId: sale.orderId,
      items: [{ orderItemId: sale.orderItemId, quantity: BigInt(1) }],
      reason: "Owner return",
      idempotencyKey: randomUUID(),
    });
    await services("MANAGER").receive.execute({
      returnId: manager.returnId,
      returnItemId: manager.items[0]!.returnItemId,
      idempotencyKey: randomUUID(),
    });
    await services("OWNER").receive.execute({
      returnId: owner.returnId,
      returnItemId: owner.items[0]!.returnItemId,
      idempotencyKey: randomUUID(),
    });
    expect((await itemState(manager.items[0]!.returnItemId)).state).toBe("RECEIVED");
    expect((await itemState(owner.items[0]!.returnItemId)).state).toBe("RECEIVED");
  });

  it("serializes competing Return requests for the last sold unit", async () => {
    const sale = await tenant.sold();
    const command = { orderId: sale.orderId, items: [{ orderItemId: sale.orderItemId, quantity: BigInt(1) }], reason: "Race" };
    const outcomes = await Promise.allSettled([services().create.execute({ ...command, idempotencyKey: randomUUID() }), services("CASHIER").create.execute({ ...command, idempotencyKey: randomUUID() })]);
    expect(outcomes.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.filter((r) => r.status === "rejected")).toHaveLength(1);
    const totals = await fixture.admin.sql`select sum(quantity)::text as quantity from public.return_items where order_item_id=${sale.orderItemId}::uuid`;
    expect(totals[0]!.quantity).toBe("1");
  });

  it("replays concurrent same-key Return creation and conflicts for changed quantity", async () => {
    const sale = await tenant.sold(BigInt(3));
    const command = { orderId: sale.orderId, items: [{ orderItemId: sale.orderItemId, quantity: BigInt(1) }], reason: "Same operation", idempotencyKey: randomUUID() };
    const [a, b] = await Promise.all([services().create.execute(command), services().create.execute(command)]);
    expect(a).toEqual(b);
    await expect(services().create.execute({ ...command, items: [{ orderItemId: sale.orderItemId, quantity: BigInt(2) }] })).rejects.toThrow("Return workflow failed: IDEMPOTENCY_CONFLICT");
    expect((await tenant.counts()).returns).toBe(1);
  });

  it("rejects physical Return against unfulfilled Wholesale units", async () => {
    const sale = await tenant.sold(BigInt(1), false, BigInt(0), false);
    await expect(services().create.execute({ orderId: sale.orderId, items: [{ orderItemId: sale.orderItemId, quantity: BigInt(1) }], reason: "Not yet sold physically", idempotencyKey: randomUUID() })).rejects.toThrow("Return workflow failed: INVALID_STATE");
    expect((await tenant.counts()).returns).toBe(0);
  });

  it("rejects non-positive, duplicate, malformed, and unknown Return input safely", async () => {
    const sale = await tenant.sold();
    const item = { orderItemId: sale.orderItemId, quantity: BigInt(1) };
    const before = await tenant.counts();
    await expect(services().create.execute({ ...item, orderId: sale.orderId, items: [{ ...item, quantity: BigInt(0) }], reason: "Invalid", idempotencyKey: randomUUID() })).rejects.toMatchObject({ code: "INVALID_QUANTITY" });
    await expect(services().create.execute({ ...item, orderId: sale.orderId, items: [{ ...item, quantity: BigInt(-1) }], reason: "Invalid", idempotencyKey: randomUUID() })).rejects.toMatchObject({ code: "INVALID_QUANTITY" });
    await expect(services().create.execute({ ...item, orderId: randomUUID(), items: [item], reason: "Unknown", idempotencyKey: randomUUID() })).rejects.toMatchObject({ code: "ORDER_NOT_FOUND" });
    await expect(services().create.execute({ ...item, orderId: sale.orderId, items: [item, item], reason: "Duplicate", idempotencyKey: randomUUID() })).rejects.toMatchObject({ code: "INVALID_QUANTITY" });
    await expect(services().create.execute({ ...item, orderId: sale.orderId, items: [malformedReturnItem()], reason: "Malformed", idempotencyKey: randomUUID() })).rejects.toMatchObject({ code: "INVALID_STATE" });
    expect(await tenant.counts()).toEqual(before);
  });

  it("records full receipt without stock and requires receipt before inspection", async () => {
    const result = await recorded(BigInt(3));
    const stock = await tenant.stock();
    await expect(services().inspect.execute(disposition(result, BigInt(3), BigInt(0)))).rejects.toThrow("Return workflow failed: INVALID_STATE");
    const key = randomUUID();
    const a = await services("CASHIER").receive.execute({ ...result, idempotencyKey: key });
    const b = await services("CASHIER").receive.execute({ ...result, idempotencyKey: key });
    expect(a).toEqual(b);
    expect(await tenant.stock()).toEqual(stock);
    await expect(services("CASHIER").receive.execute({ ...result, idempotencyKey: randomUUID() })).rejects.toMatchObject({ code: "INVALID_STATE" });
    expect(await itemState(result.returnItemId)).toMatchObject({
      quantity: "3", state: "RECEIVED", received_by: tenant.actors.CASHIER,
      sellable_quantity: null, unsellable_quantity: null, inspected_by: null, inspected_at: null, inspection_note: null,
    });
    expect((await tenant.counts()).refunds).toBe(0);
  });

  it("writes one trusted outbox event for recording and one for full receipt", async () => {
    const sale = await tenant.sold();
    const createKey = randomUUID();
    const created = await services("CASHIER").create.execute({
      orderId: sale.orderId,
      items: [{ orderItemId: sale.orderItemId, quantity: BigInt(1) }],
      reason: "Outbox event coverage",
      idempotencyKey: createKey,
    });
    const receiveKey = randomUUID();
    await services("CASHIER").receive.execute({
      returnId: created.returnId,
      returnItemId: created.items[0]!.returnItemId,
      idempotencyKey: receiveKey,
    });

    const events = await fixture.admin.sql`select event_type,operation_namespace,idempotency_key,
      payload->>'businessId' as business_id,payload->>'locationId' as location_id,payload->>'actorId' as actor_id
      from public.outbox_events where business_id=${tenant.businessId}::uuid
        and operation_namespace in ('sales.create-return','sales.receive-return')
        and idempotency_key in (${createKey},${receiveKey}) order by operation_namespace`;
    expect(events).toEqual([
      { event_type: "sales.return_recorded.v1", operation_namespace: "sales.create-return", idempotency_key: createKey,
        business_id: tenant.businessId, location_id: tenant.locationId, actor_id: tenant.actors.CASHIER },
      { event_type: "sales.return_received.v1", operation_namespace: "sales.receive-return", idempotency_key: receiveKey,
        business_id: tenant.businessId, location_id: tenant.locationId, actor_id: tenant.actors.CASHIER },
    ]);
  });

  it("restocks only sellable quantity and preserves an unrelated active reservation", async () => {
    const result = await received(BigInt(3));
    await tenant.sold(BigInt(2), false, BigInt(0), false);
    const before = await tenant.stock();
    await services("OWNER").inspect.execute(disposition(result, BigInt(2), BigInt(1)));
    const after = await tenant.stock();
    expect(BigInt(String(after.on_hand)) - BigInt(String(before.on_hand))).toBe(BigInt(2));
    expect(after.reserved).toBe(before.reserved);
    expect(BigInt(String(after.available)) - BigInt(String(before.available))).toBe(BigInt(2));
    const item = await itemState(result.returnItemId);
    expect(item.state).toBe("INSPECTED");
    expect(String(item.sellable_quantity)).toBe("2");
    expect(String(item.unsellable_quantity)).toBe("1");
    const movements = await fixture.admin.sql`select * from public.stock_movements where business_id=${tenant.businessId}::uuid and movement_type::text='RETURN_RESTOCK'`;
    expect(movements).toHaveLength(1);
    expect(String(movements[0]!.quantity_delta)).toBe("2");
    expect(movements[0]).toMatchObject({ source_return_id: result.returnId, source_return_item_id: result.returnItemId, source_order_id: result.orderId, source_order_item_id: result.orderItemId, product_id: tenant.productA, location_id: tenant.locationId });
  });

  it("exposes RETURN_RESTOCK in the Manager inventory history projection", async () => {
    const result = await received();
    await services("MANAGER").inspect.execute(disposition(result, BigInt(1), BigInt(0)));
    const inventoryQuery = new InventoryQueryService(
      { getExecutionContext: () => Promise.resolve(tenant.context("MANAGER")) },
      tenant.transactions,
      new DrizzleInventoryRepositoryFactory(),
    );

    const snapshot = await inventoryQuery.snapshot(tenant.businessId, tenant.locationId);
    expect(snapshot.movements.filter((movement) => movement.movementType === "RETURN_RESTOCK")).toHaveLength(1);
  });

  it("audits fully unsellable inspection without stock movement or financial refund", async () => {
    const result = await received(BigInt(2));
    const beforeStock = await tenant.stock();
    const before = await tenant.counts();
    await services().inspect.execute(disposition(result, BigInt(0), BigInt(2)));
    expect(await tenant.stock()).toEqual(beforeStock);
    const after = await tenant.counts();
    expect(after.stock_movements).toBe(before.stock_movements);
    expect(after.refunds).toBe(0);
    expect((await itemState(result.returnItemId)).state).toBe("INSPECTED");
  });

  it("denies Cashier inspection and mismatched disposition quantities", async () => {
    const result = await received(BigInt(3));
    const before = await tenant.counts();
    await expect(services("CASHIER").inspect.execute(disposition(result, BigInt(3), BigInt(0)))).rejects.toThrow("Return workflow failed: NOT_AUTHORIZED");
    await expect(services().inspect.execute(disposition(result, BigInt(1), BigInt(1)))).rejects.toThrow("Return workflow failed: INVALID_QUANTITY");
    await expect(services().inspect.execute(disposition(result, BigInt(-1), BigInt(4)))).rejects.toThrow("Return workflow failed: INVALID_QUANTITY");
    expect(await tenant.counts()).toEqual(before);
    expect((await itemState(result.returnItemId)).state).toBe("RECEIVED");
  });

  it.each([
    [false, BigInt(1), BigInt(0)],
    [true, BigInt(0), BigInt(1)],
  ])("serializes double/conflicting inspection (conflicting=%s)", async (_conflicting, secondSellable, secondUnsellable) => {
    const result = await received();
    const before = await tenant.stock();
    const outcomes = await Promise.allSettled([
      services().inspect.execute(disposition(result, BigInt(1), BigInt(0))),
      services("OWNER").inspect.execute(disposition(result, secondSellable, secondUnsellable)),
    ]);
    expect(outcomes.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.filter((r) => r.status === "rejected")).toHaveLength(1);
    const item = await itemState(result.returnItemId);
    const sellable = BigInt(String(item.sellable_quantity));
    expect(BigInt(String((await tenant.stock()).on_hand)) - BigInt(String(before.on_hand))).toBe(sellable);
    const moves = await fixture.admin.sql`select count(*)::int as n from public.stock_movements where business_id=${tenant.businessId}::uuid and movement_type::text='RETURN_RESTOCK'`;
    expect(moves[0]!.n).toBe(expectedRestockMovementCount(sellable));
  });

  it("same inspection key replays once and changed disposition conflicts", async () => {
    const result = await received();
    const command = disposition(result, BigInt(1), BigInt(0));
    const [a, b] = await Promise.all([services().inspect.execute(command), services().inspect.execute(command)]);
    expect(a).toEqual(b);
    await expect(services().inspect.execute({ ...command, sellableQuantity: BigInt(0), unsellableQuantity: BigInt(1) })).rejects.toThrow("Return workflow failed: IDEMPOTENCY_CONFLICT");
    expect(await tenant.stock()).toMatchObject({ on_hand: "100" });
  });

  it("keeps all six Return and Refund idempotency namespaces replay-safe", async () => {
    const sale = await tenant.sold(BigInt(2));

    const createKey = randomUUID();
    const createCommand = {
      orderId: sale.orderId,
      items: [{ orderItemId: sale.orderItemId, quantity: BigInt(1) }],
      reason: "Six namespace return",
      idempotencyKey: createKey,
    };
    const created = await services("CASHIER").create.execute(createCommand);
    expect(await services("CASHIER").create.execute(createCommand)).toEqual(created);
    await expect(services("CASHIER").create.execute({ ...createCommand, reason: "Changed reason" }))
      .rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });

    const receiveKey = randomUUID();
    const receiveCommand = { returnId: created.returnId, returnItemId: created.items[0]!.returnItemId, idempotencyKey: receiveKey };
    const receivedResult = await services("CASHIER").receive.execute(receiveCommand);
    expect(await services("CASHIER").receive.execute(receiveCommand)).toEqual(receivedResult);
    await expect(services("CASHIER").receive.execute({ ...receiveCommand, returnItemId: randomUUID() }))
      .rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });

    const inspectKey = randomUUID();
    const inspectCommand = disposition(receivedResult, BigInt(1), BigInt(0), inspectKey);
    const inspected = await services().inspect.execute(inspectCommand);
    expect(await services().inspect.execute(inspectCommand)).toEqual(inspected);
    await expect(services().inspect.execute({ ...inspectCommand, sellableQuantity: BigInt(0), unsellableQuantity: BigInt(1) }))
      .rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });

    const requestKey = randomUUID();
    const requestCommand = { orderId: sale.orderId, amount: php(100), reason: "Six namespace refund", idempotencyKey: requestKey };
    const requested = await services("CASHIER").request.execute(requestCommand);
    expect(await services("CASHIER").request.execute(requestCommand)).toEqual(requested);
    await expect(services("CASHIER").request.execute({ ...requestCommand, amount: php(200) }))
      .rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });

    const approvalKey = randomUUID();
    const approvalOther = await refundRequest(sale.orderId, BigInt(100));
    const approved = await services().approve.execute({ refundRequestId: requested.refundRequestId, idempotencyKey: approvalKey });
    expect(await services().approve.execute({ refundRequestId: requested.refundRequestId, idempotencyKey: approvalKey })).toEqual(approved);
    await expect(services().approve.execute({ refundRequestId: approvalOther.refundRequestId, idempotencyKey: approvalKey }))
      .rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });

    const rejectKey = randomUUID();
    const rejectRequest = await refundRequest(sale.orderId, BigInt(100));
    const rejectOther = await refundRequest(sale.orderId, BigInt(100));
    const rejectedResult = await services().reject.execute({ refundRequestId: rejectRequest.refundRequestId, idempotencyKey: rejectKey });
    expect(await services().reject.execute({ refundRequestId: rejectRequest.refundRequestId, idempotencyKey: rejectKey })).toEqual(rejectedResult);
    await expect(services().reject.execute({ refundRequestId: rejectOther.refundRequestId, idempotencyKey: rejectKey }))
      .rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  });

  it("Cashier requests no money effect; approval is separate and does not restock", async () => {
    const sale = await tenant.sold();
    const beforeStock = await tenant.stock();
    const request = await refundRequest(sale.orderId, BigInt(200));
    expect(await financial(sale.orderId)).toEqual({ paid: "1000", refunded: "0" });
    await expect(services("CASHIER").approve.execute({ refundRequestId: request.refundRequestId, idempotencyKey: randomUUID() })).rejects.toThrow("Return workflow failed: NOT_AUTHORIZED");
    await services("OWNER").approve.execute({ refundRequestId: request.refundRequestId, idempotencyKey: randomUUID() });
    expect(await financial(sale.orderId)).toEqual({ paid: "1000", refunded: "200" });
    expect(await tenant.stock()).toEqual(beforeStock);
    const history = await fixture.admin.sql`select requested_by,decided_by from public.refund_requests where id=${request.refundRequestId}::uuid`;
    expect(history[0]).toMatchObject({ requested_by: tenant.actors.CASHIER, decided_by: tenant.actors.OWNER });
    const query = new SalesOrderQueryService({ getExecutionContext: () => Promise.resolve(tenant.context()) }, tenant.transactions, new DrizzleSalesQueryRepositoryFactory());
    const detail = await query.getOrderDetail({ businessId: tenant.businessId, locationId: tenant.locationId, orderId: asOrderId(sale.orderId) });
    expect(detail.outstandingAmount).toEqual(php(0));
    expect(detail.paidAmount).toEqual(php(1000));
    expect(detail.paymentStatus).toBe("PAID");
  });

  it("refund does not reopen or increase partially paid Wholesale receivables", async () => {
    const sale = await tenant.sold(BigInt(1), false, BigInt(500));
    const request = await refundRequest(sale.orderId, BigInt(200));
    await services().approve.execute({ refundRequestId: request.refundRequestId, idempotencyKey: randomUUID() });
    expect(await financial(sale.orderId)).toEqual({ paid: "500", refunded: "200" });
    const query = new SalesOrderQueryService({ getExecutionContext: () => Promise.resolve(tenant.context()) }, tenant.transactions, new DrizzleSalesQueryRepositoryFactory());
    const detail = await query.getOrderDetail({ businessId: tenant.businessId, locationId: tenant.locationId, orderId: asOrderId(sale.orderId) });
    expect(detail.outstandingAmount).toEqual(php(500));
    expect(detail.paymentStatus).toBe("PARTIALLY_PAID");
  });

  it("serializes competing approvals so total Refunds cannot exceed collected money", async () => {
    const sale = await tenant.sold();
    const [a, b] = await Promise.all([refundRequest(sale.orderId, BigInt(700)), refundRequest(sale.orderId, BigInt(700))]);
    const outcomes = await Promise.allSettled([
      services().approve.execute({ refundRequestId: a.refundRequestId, idempotencyKey: randomUUID() }),
      services("OWNER").approve.execute({ refundRequestId: b.refundRequestId, idempotencyKey: randomUUID() }),
    ]);
    expect(outcomes.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.filter((r) => r.status === "rejected")).toHaveLength(1);
    expect(await financial(sale.orderId)).toEqual({ paid: "1000", refunded: "700" });
  });

  it("shares the parent Order lock with concurrent later Payment collection", async () => {
    const sale = await tenant.sold(BigInt(1), false, BigInt(500));
    const request = await refundRequest(sale.orderId, BigInt(500));
    const payment = new RecordOrderPayment(
      { getExecutionContext: () => Promise.resolve(tenant.context("MANAGER")) }, tenant.transactions, new DrizzleSalesRepositoryFactory(),
    );
    const outcomes = await Promise.allSettled([
      services("MANAGER").approve.execute({ refundRequestId: request.refundRequestId, idempotencyKey: randomUUID() }),
      payment.execute({ orderId: asOrderId(sale.orderId), idempotencyKey: randomUUID(), method: "CASH", amount: php(500) }),
    ]);
    expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(2);
    expect(await financial(sale.orderId)).toEqual({ paid: "1000", refunded: "500" });
  });

  it("replays identical refund keys and rejects changed request semantics", async () => {
    const sale = await tenant.sold();
    const key = randomUUID();
    const [a, b] = await Promise.all([refundRequest(sale.orderId, BigInt(500), key), refundRequest(sale.orderId, BigInt(500), key)]);
    expect(a).toEqual(b);
    await expect(refundRequest(sale.orderId, BigInt(600), key)).rejects.toThrow("Return workflow failed: IDEMPOTENCY_CONFLICT");
    const command = { refundRequestId: a.refundRequestId, idempotencyKey: randomUUID() };
    const [approvedA, approvedB] = await Promise.all([services().approve.execute(command), services().approve.execute(command)]);
    expect(approvedA).toEqual(approvedB);
    expect(await financial(sale.orderId)).toEqual({ paid: "1000", refunded: "500" });
  });

  it("rejects a request without financial effect and cannot later approve it", async () => {
    const sale = await tenant.sold();
    const request = await refundRequest(sale.orderId);
    const command = { refundRequestId: request.refundRequestId, idempotencyKey: randomUUID() };
    const a = await services().reject.execute(command);
    expect(await services().reject.execute(command)).toEqual(a);
    await expect(services().approve.execute({ ...command, idempotencyKey: randomUUID() })).rejects.toThrow("Return workflow failed: INVALID_STATE");
    expect(await financial(sale.orderId)).toEqual({ paid: "1000", refunded: "0" });
  });

  it("allows Manager and Owner requests, preserves optional Return linkage, and rejects invalid linkage", async () => {
    const linked = await recorded();
    const before = await financial(linked.orderId);
    const manager = await services("MANAGER").request.execute({
      orderId: linked.orderId, amount: php(100), reason: "Manager refund request",
      returnId: linked.returnId, returnItemId: linked.returnItemId, idempotencyKey: randomUUID(),
    });
    const owner = await services("OWNER").request.execute({
      orderId: linked.orderId, amount: php(200), reason: "Owner refund request",
      returnId: linked.returnId, idempotencyKey: randomUUID(),
    });
    expect(manager.status).toBe("PENDING");
    expect(owner.status).toBe("PENDING");
    expect((await tenant.counts()).refunds).toBe(0);
    expect(await financial(linked.orderId)).toEqual(before);
    await expect(services().request.execute({
      orderId: linked.orderId, amount: php(1), reason: "Unknown Return", returnId: randomUUID(), idempotencyKey: randomUUID(),
    })).rejects.toMatchObject({ code: "RETURN_NOT_FOUND" });
    await expect(services().request.execute({
      orderId: linked.orderId, amount: php(1), reason: "Missing Return", returnItemId: linked.returnItemId, idempotencyKey: randomUUID(),
    })).rejects.toMatchObject({ code: "INVALID_STATE" });
    await expect(services().request.execute({
      orderId: linked.orderId, amount: php(1), reason: "Wrong ReturnItem", returnId: linked.returnId, returnItemId: randomUUID(), idempotencyKey: randomUUID(),
    })).rejects.toMatchObject({ code: "RETURN_NOT_FOUND" });
  });

  it("allows exact full-capacity approval and derives nonnegative refund balances", async () => {
    const sale = await tenant.sold();
    const request = await services("MANAGER").request.execute({
      orderId: sale.orderId, amount: php(1000), reason: "Full collected refund", idempotencyKey: randomUUID(),
    });
    const approved = await services("OWNER").approve.execute({ refundRequestId: request.refundRequestId, idempotencyKey: randomUUID() });
    expect(approved.status).toBe("APPROVED");
    expect(approved.refundId).toBeTruthy();
    const query = new SalesReturnQueryService(
      { getExecutionContext: () => Promise.resolve(tenant.context("MANAGER")) }, tenant.transactions, new DrizzleReturnQueryRepositoryFactory(),
    );
    await expect(query.getOrderReturnable({ businessId: tenant.businessId, locationId: tenant.locationId, orderId: sale.orderId }))
      .resolves.toMatchObject({ paidAmount: "1000", refundedAmount: "1000", netPaidAmount: "0", refundableAmount: "0", outstandingAmount: "0", paymentStatus: "PAID", refundStatus: "REFUNDED" });
    const facts = await fixture.admin.sql`select f.amount_minor::text as amount, f.approved_by, f.refund_request_id::text as refund_request_id
      from public.refunds f where f.order_id=${sale.orderId}::uuid`;
    expect(facts).toEqual([{ amount: "1000", approved_by: tenant.actors.OWNER, refund_request_id: request.refundRequestId }]);
    expect(await financial(sale.orderId)).toEqual({ paid: "1000", refunded: "1000" });
  });

  it("rolls back approval when Refund insertion or idempotency completion fails", async () => {
    const refundFailureSale = await tenant.sold();
    const refundFailureRequest = await refundRequest(refundFailureSale.orderId, BigInt(300));
    const beforeRefundFailure = await tenant.counts();
    await expect(services("MANAGER", tenant, tenant.transactions, failRefund()).approve.execute({
      refundRequestId: refundFailureRequest.refundRequestId, idempotencyKey: randomUUID(),
    })).rejects.toThrow("Return workflow failed: PERSISTENCE_FAILED");
    expect(await tenant.counts()).toEqual(beforeRefundFailure);
    expect(await financial(refundFailureSale.orderId)).toEqual({ paid: "1000", refunded: "0" });
    expect((await fixture.admin.sql`select status from public.refund_requests where id=${refundFailureRequest.refundRequestId}::uuid`)[0]!.status).toBe("PENDING");

    const idempotencyFailureSale = await tenant.sold();
    const idempotencyFailureRequest = await refundRequest(idempotencyFailureSale.orderId, BigInt(300));
    const beforeIdempotencyFailure = await tenant.counts();
    await expect(services("MANAGER", tenant, tenant.transactions, failIdempotencyCompletion()).approve.execute({
      refundRequestId: idempotencyFailureRequest.refundRequestId, idempotencyKey: randomUUID(),
    })).rejects.toThrow("Return workflow failed: PERSISTENCE_FAILED");
    expect(await tenant.counts()).toEqual(beforeIdempotencyFailure);
    expect(await financial(idempotencyFailureSale.orderId)).toEqual({ paid: "1000", refunded: "0" });
    expect((await fixture.admin.sql`select status from public.refund_requests where id=${idempotencyFailureRequest.refundRequestId}::uuid`)[0]!.status).toBe("PENDING");
  });

  it("keeps approval and rejection namespaces isolated while preventing later decisions", async () => {
    const sale = await tenant.sold();
    const first = await refundRequest(sale.orderId, BigInt(100));
    const second = await refundRequest(sale.orderId, BigInt(100));
    const approvalKey = randomUUID();
    await services().approve.execute({ refundRequestId: first.refundRequestId, idempotencyKey: approvalKey });
    await expect(services().approve.execute({ refundRequestId: second.refundRequestId, idempotencyKey: approvalKey }))
      .rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
    await expect(services("MANAGER").reject.execute({ refundRequestId: first.refundRequestId, idempotencyKey: randomUUID() }))
      .rejects.toMatchObject({ code: "INVALID_STATE" });
    const rejected = await services("OWNER").reject.execute({ refundRequestId: second.refundRequestId, idempotencyKey: randomUUID() });
    expect(rejected.status).toBe("REJECTED");
    expect(await financial(sale.orderId)).toEqual({ paid: "1000", refunded: "100" });
  });

  it("restocks historical whole Bundle components despite changed Catalog composition", async () => {
    const result = await received(BigInt(2), true);
    expect(result.snapshot).not.toBeNull();
    await fixture.admin.sql`update public.bundle_components set product_id=${tenant.productC}::uuid, required_quantity=4
      where business_id=${tenant.businessId}::uuid and bundle_id=${tenant.bundleId}::uuid and product_id=${tenant.productB}::uuid`;
    const a = await tenant.stock(tenant.productA);
    const b = await tenant.stock(tenant.productB);
    await services().inspect.execute(disposition(result, BigInt(1), BigInt(1)));
    expect(BigInt(String((await tenant.stock(tenant.productA)).on_hand)) - BigInt(String(a.on_hand))).toBe(BigInt(1));
    expect(BigInt(String((await tenant.stock(tenant.productB)).on_hand)) - BigInt(String(b.on_hand))).toBe(BigInt(2));
    const newComponentMovement = await fixture.admin.sql`select count(*)::int as n from public.stock_movements
      where business_id=${tenant.businessId}::uuid and movement_type::text='RETURN_RESTOCK' and product_id=${tenant.productC}::uuid`;
    expect(newComponentMovement[0]!.n).toBe(0);
  });

  it("reconstructs an unambiguous legacy Bundle from immutable sale movements", async () => {
    const sale = await tenant.sold(BigInt(2), true);
    await makeLegacyBundle(sale);
    const result = await services("CASHIER").create.execute({
      orderId: sale.orderId, items: [{ orderItemId: sale.orderItemId, quantity: BigInt(2) }], reason: "Legacy Bundle", idempotencyKey: randomUUID(),
    });
    expect((await itemState(result.items[0]!.returnItemId)).historical_bundle_source).toBe("LEGACY_SALE_MOVEMENTS");
    await services("CASHIER").receive.execute({ returnId: result.returnId, returnItemId: result.items[0]!.returnItemId, idempotencyKey: randomUUID() });
    const beforeA = await tenant.stock(tenant.productA);
    const beforeB = await tenant.stock(tenant.productB);
    await services("MANAGER").inspect.execute({
      returnId: result.returnId, returnItemId: result.items[0]!.returnItemId,
      sellableQuantity: BigInt(1), unsellableQuantity: BigInt(1), idempotencyKey: randomUUID(),
    });
    expect(BigInt(String((await tenant.stock(tenant.productA)).on_hand)) - BigInt(String(beforeA.on_hand))).toBe(BigInt(1));
    expect(BigInt(String((await tenant.stock(tenant.productB)).on_hand)) - BigInt(String(beforeB.on_hand))).toBe(BigInt(2));
    const movements = await fixture.admin.sql`select historical_bundle_source,product_id,quantity_delta::text as quantity
      from public.stock_movements where source_return_item_id=${result.items[0]!.returnItemId}::uuid order by product_id`;
    expect(movements).toEqual([
      { historical_bundle_source: "LEGACY_SALE_MOVEMENTS", product_id: tenant.productA, quantity: "1" },
      { historical_bundle_source: "LEGACY_SALE_MOVEMENTS", product_id: tenant.productB, quantity: "2" },
    ].toSorted((left, right) => left.product_id.localeCompare(right.product_id)));
  });

  it("keeps an ambiguous legacy Bundle recordable/receivable but fails closed for positive restock", async () => {
    const sale = await tenant.sold(BigInt(1), true);
    await makeLegacyBundle(sale, true);
    const result = await services("CASHIER").create.execute({
      orderId: sale.orderId, items: [{ orderItemId: sale.orderItemId, quantity: BigInt(1) }], reason: "Ambiguous legacy Bundle", idempotencyKey: randomUUID(),
    });
    await services("CASHIER").receive.execute({ returnId: result.returnId, returnItemId: result.items[0]!.returnItemId, idempotencyKey: randomUUID() });
    const before = await tenant.counts();
    const beforeA = await tenant.stock(tenant.productA);
    await expect(services("MANAGER").inspect.execute({
      returnId: result.returnId, returnItemId: result.items[0]!.returnItemId,
      sellableQuantity: BigInt(1), unsellableQuantity: BigInt(0), idempotencyKey: randomUUID(),
    })).rejects.toMatchObject({ code: "HISTORICAL_BUNDLE_COMPONENTS_UNAVAILABLE" });
    expect(await tenant.counts()).toEqual(before);
    expect(await tenant.stock(tenant.productA)).toEqual(beforeA);
    expect((await itemState(result.items[0]!.returnItemId)).state).toBe("RECEIVED");
    await services("MANAGER").inspect.execute({
      returnId: result.returnId, returnItemId: result.items[0]!.returnItemId,
      sellableQuantity: BigInt(0), unsellableQuantity: BigInt(1), idempotencyKey: randomUUID(),
    });
    expect((await itemState(result.items[0]!.returnItemId)).state).toBe("INSPECTED");
  });

  it("denies cross-tenant Return, receipt, inspection and refund commands", async () => {
    const result = await received();
    const request = await refundRequest(result.orderId);
    const foreign = await fixture.tenant();
    const bad = services("MANAGER", foreign);
    await expect(bad.create.execute({ orderId: result.orderId, items: [{ orderItemId: result.orderItemId, quantity: BigInt(1) }], reason: "Foreign", idempotencyKey: randomUUID() })).rejects.toThrow("Return workflow failed: ORDER_NOT_FOUND");
    await expect(bad.receive.execute({ ...result, idempotencyKey: randomUUID() })).rejects.toThrow("Return workflow failed: RETURN_NOT_FOUND");
    await expect(bad.inspect.execute(disposition(result, BigInt(1), BigInt(0)))).rejects.toThrow("Return workflow failed: RETURN_NOT_FOUND");
    await expect(bad.request.execute({ orderId: result.orderId, amount: php(1), reason: "Foreign", idempotencyKey: randomUUID() })).rejects.toThrow("Return workflow failed: ORDER_NOT_FOUND");
    await expect(bad.approve.execute({ refundRequestId: request.refundRequestId, idempotencyKey: randomUUID() })).rejects.toThrow("Return workflow failed: REFUND_REQUEST_NOT_FOUND");
    expect((await foreign.counts()).returns).toBe(0);
    expect((await itemState(result.returnItemId)).state).toBe("RECEIVED");
    expect(await financial(result.orderId)).toEqual({ paid: "1000", refunded: "0" });
  });

  it("rolls back Return/ReturnItem/idempotency if outbox persistence fails", async () => {
    const sale = await tenant.sold();
    const before = await tenant.counts();
    await expect(services("MANAGER", tenant, tenant.transactions, failOutbox()).create.execute({ orderId: sale.orderId, items: [{ orderItemId: sale.orderItemId, quantity: BigInt(1) }], reason: "Injected rollback", idempotencyKey: randomUUID() })).rejects.toThrow("Return workflow failed: PERSISTENCE_FAILED");
    expect(await tenant.counts()).toEqual(before);
  });

  it("rolls back full receipt state and idempotency if its outbox write fails", async () => {
    const result = await recorded();
    const before = await tenant.counts();
    await expect(services("CASHIER", tenant, tenant.transactions, failOutbox()).receive.execute({
      ...result,
      idempotencyKey: randomUUID(),
    })).rejects.toThrow("Return workflow failed: PERSISTENCE_FAILED");
    expect(await tenant.counts()).toEqual(before);
    expect(await itemState(result.returnItemId)).toMatchObject({ state: "RECORDED", received_by: null, received_at: null });
  });

  it("rolls back inspection, restock and idempotency if outbox persistence fails", async () => {
    const result = await received();
    const before = await tenant.counts();
    const stock = await tenant.stock();
    await expect(services("MANAGER", tenant, tenant.transactions, failOutbox()).inspect.execute(disposition(result, BigInt(1), BigInt(0)))).rejects.toThrow("Return workflow failed: PERSISTENCE_FAILED");
    expect(await tenant.counts()).toEqual(before);
    expect(await tenant.stock()).toEqual(stock);
    expect((await itemState(result.returnItemId)).state).toBe("RECEIVED");
  });

  it("rolls back approval, actual Refund and idempotency if outbox persistence fails", async () => {
    const sale = await tenant.sold();
    const request = await refundRequest(sale.orderId);
    const before = await tenant.counts();
    await expect(services("MANAGER", tenant, tenant.transactions, failOutbox()).approve.execute({ refundRequestId: request.refundRequestId, idempotencyKey: randomUUID() })).rejects.toThrow("Return workflow failed: PERSISTENCE_FAILED");
    expect(await tenant.counts()).toEqual(before);
    expect(await financial(sale.orderId)).toEqual({ paid: "1000", refunded: "0" });
    const row = await fixture.admin.sql`select status from public.refund_requests where id=${request.refundRequestId}::uuid`;
    expect(row[0]!.status).toBe("PENDING");
  });

  it("restores Sales and Inventory operation markers within the same PostgreSQL transaction", async () => {
    const result = await received();
    await tenant.transactions.withinActorTransaction(tenant.context().actorId, async (tx: TransactionContext) => {
      await tx.query("select set_config('request.sales_internal_operation','unrelated-sales',true), set_config('request.inventory_internal_operation','unrelated-inventory',true)");
      const bound: TransactionManager = { withinTransaction: (work) => work(tx), withinActorTransaction: (_actor, work) => work(tx) };
      await services("MANAGER", tenant, bound).inspect.execute(disposition(result, BigInt(1), BigInt(0)));
      const markers = await tx.query("select current_setting('request.sales_internal_operation',true) as sales, current_setting('request.inventory_internal_operation',true) as inventory");
      expect(markers[0]).toEqual({ sales: "unrelated-sales", inventory: "unrelated-inventory" });
    });
  });
});
