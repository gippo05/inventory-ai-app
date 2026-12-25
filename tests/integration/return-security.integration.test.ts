import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  CreateReturn, ReceiveReturn, InspectReturn, RequestRefund, ApproveRefund, DrizzleReturnRepositoryFactory,
} from "../../src/modules/sales";
import { DrizzleInventoryRepositoryFactory, TransactionBoundInventoryReturnWriterFactory } from "../../src/modules/inventory";
import { postgresErrorCode } from "../../src/shared/infrastructure/database/postgres-error";
import type { TransactionContext } from "../../src/shared/primitives/transaction";
import { ReturnsFixture, php, type ReturnTenant, type TestRole } from "./fixtures/returns-fixture";

const sqlStateOrCommitted = (code: string | undefined): string => code ?? "COMMITTED";

async function rejected(work: Promise<unknown>, codes: readonly string[] = ["42501", "23514", "23505"]) {
  let error: unknown;
  try { await work; } catch (caught) { error = caught; }
  expect(error).not.equal(undefined, "The forbidden SQL transaction must reject");
  expect(codes).toContain(postgresErrorCode(error));
}
function cloneRestock(tx: TransactionContext, movementId: string, actorId: string, overrides: { quantity?: string; returnId?: string } = {}) {
  return tx.query(`insert into public.stock_movements(business_id,inventory_position_id,product_id,location_id,
    movement_type,quantity_delta,on_hand_before,on_hand_after,reserved_after,available_after,actor_id,
    operation_namespace,idempotency_key,source_return_id,source_return_item_id,source_order_id,source_order_item_id,historical_bundle_source)
    select business_id,inventory_position_id,product_id,location_id,movement_type,
    coalesce($2::bigint,quantity_delta),on_hand_before,on_hand_after,reserved_after,available_after,$5::uuid,
    operation_namespace,$3,coalesce($4::uuid,source_return_id),source_return_item_id,source_order_id,source_order_item_id,historical_bundle_source
    from public.stock_movements where id=$1::uuid`, [movementId, overrides.quantity ?? null, randomUUID(), overrides.returnId ?? null, actorId]);
}
describe("Sprint 4 direct PostgreSQL and RLS boundaries", () => {
  const fixture = new ReturnsFixture();
  let tenant: ReturnTenant;
  const repositories = new DrizzleReturnRepositoryFactory();
  const inventory = new TransactionBoundInventoryReturnWriterFactory(new DrizzleInventoryRepositoryFactory());
  beforeAll(() => fixture.start());
  beforeEach(async () => { tenant = await fixture.tenant(); });
  afterAll(() => fixture.close());

  function commands(role: TestRole = "MANAGER") {
    const deps = [{ getExecutionContext: () => Promise.resolve(tenant.context(role)) }, tenant.transactions, repositories, inventory] as const;
    return { create: new CreateReturn(...deps), receive: new ReceiveReturn(...deps), inspect: new InspectReturn(...deps),
      request: new RequestRefund(...deps), approve: new ApproveRefund(...deps) };
  }
  async function returned(receive = false) {
    const sale = await tenant.sold();
    const result = await commands("CASHIER").create.execute({ orderId: sale.orderId, reason: "Security test",
      items: [{ orderItemId: sale.orderItemId, quantity: BigInt(1) }], idempotencyKey: randomUUID() });
    const data = { ...sale, returnId: result.returnId, returnItemId: result.items[0]!.returnItemId };
    if (receive) await commands("CASHIER").receive.execute({ ...data, idempotencyKey: randomUUID() });
    return data;
  }
  async function asActor<T>(role: TestRole, salesMarker: string, work: (tx: TransactionContext) => Promise<T>): Promise<T> {
    return await tenant.transactions.withinActorTransaction(tenant.actors[role], async (tx) => {
      await tx.query("select set_config('request.sales_internal_operation',$1,true)", [salesMarker]);
      await tx.query("select set_config('request.inventory_internal_operation','inventory.restock-returned',true)");
      return work(tx);
    });
  }

  it("denies browser Inventory/Return/refund writes even with both internal markers", async () => {
    const sale = await tenant.sold();
    const denyBrowserWrite = async (statement: string) => {
      await rejected(fixture.admin.sql.begin(async (tx) => {
        await tx`set local role authenticated`;
        await tx`select set_config('request.jwt.claim.sub',${tenant.actors.OWNER},true)`;
        await tx`select set_config('request.sales_internal_operation','sales.approve-refund',true)`;
        await tx`select set_config('request.inventory_internal_operation','inventory.restock-returned',true)`;
        await tx.unsafe(statement);
      }), ["42501"]);
    };
    for (const table of ["returns", "return_items", "refund_requests", "refunds", "stock_movements", "inventory_positions"]) {
      await denyBrowserWrite(`insert into public.${table} default values`);
    }
    expect((await tenant.counts()).refunds).toBe(0);
    expect(sale.orderId).toBeTruthy();
  });

  it("denies Cashier inspection and financial effects with forged Sales/Inventory markers", async () => {
    const result = await returned(true);
    await rejected(asActor("CASHIER", "sales.inspect-return", (tx) => tx.query(`update public.return_items
      set state='INSPECTED',sellable_quantity=1,unsellable_quantity=0,inspected_by=auth.uid(),inspected_at=now()
      where id=$1::uuid`, [result.returnItemId])));
    const request = await commands("CASHIER").request.execute({ orderId: result.orderId, amount: php(500), reason: "Cashier request", idempotencyKey: randomUUID() });
    await rejected(asActor("CASHIER", "sales.approve-refund", (tx) => tx.query(`update public.refund_requests
      set status='APPROVED',decided_by=auth.uid(),decided_at=now() where id=$1::uuid`, [request.refundRequestId])));
    const row = (await fixture.admin.sql`select state from public.return_items where id=${result.returnItemId}::uuid`)[0]!;
    expect(row.state).toBe("RECEIVED");
    expect((await tenant.counts()).refunds).toBe(0);
  });

  it("rejects direct aggregate over-return while retaining the original recorded quantity", async () => {
    const result = await returned();
    await rejected(asActor("CASHIER", "sales.create-return", async (tx) => {
      const returnId = randomUUID();
      await tx.query(`insert into public.returns(id,business_id,location_id,order_id,reason,requested_by,recorded_at)
        values($1::uuid,$2::uuid,$3::uuid,$4::uuid,'Over-return',$5::uuid,now())`,
        [returnId, tenant.businessId, tenant.locationId, result.orderId, tenant.actors.CASHIER]);
      await tx.query(`insert into public.return_items(id,business_id,location_id,return_id,order_id,order_item_id,target_type,target_id,quantity,state)
        values($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6::uuid,'PRODUCT'::public.order_item_target_type,$7::uuid,1,'RECORDED')`,
        [randomUUID(), tenant.businessId, tenant.locationId, returnId, result.orderId, result.orderItemId, tenant.productA]);
    }), ["23514"]);
    expect((await tenant.counts()).return_items).toBe(1);
  });

  it("requires every sellable inspection to commit a complete linked Inventory effect", async () => {
    const result = await returned(true);
    const before = await tenant.stock();
    await rejected(asActor("MANAGER", "sales.inspect-return", (tx) => tx.query(`update public.return_items
      set state='INSPECTED',sellable_quantity=1,unsellable_quantity=0,inspected_by=$2::uuid,inspected_at=now()
      where id=$1::uuid`, [result.returnItemId, tenant.actors.MANAGER])), ["23514"]);
    await rejected(asActor("MANAGER", "sales.inspect-return", (tx) => tx.query(`update public.inventory_positions
      set on_hand_quantity=on_hand_quantity+1 where business_id=$1::uuid and product_id=$2::uuid`,
      [tenant.businessId, tenant.productA])), ["23514"]);
    expect(await tenant.stock()).toEqual(before);
  });

  it("rejects a no-op Inventory update paired with a fabricated valid StockMovement", async () => {
    const position = (await fixture.admin.sql`select id::text, on_hand_quantity::text as on_hand,
      reserved_quantity::text as reserved from public.inventory_positions
      where business_id=${tenant.businessId}::uuid and product_id=${tenant.productA}::uuid
        and location_id=${tenant.locationId}::uuid`)[0]!;
    const onHand = BigInt(String(position.on_hand));
    const reserved = BigInt(String(position.reserved));
    const fabricatedOnHandBefore = onHand - BigInt(1);

    let observedCode: string | undefined;
    try {
      await tenant.transactions.withinActorTransaction(tenant.actors.MANAGER, async (tx) => {
        await tx.query("select set_config('request.inventory_internal_operation','inventory.adjust-stock',true)");
        await tx.query(`update public.inventory_positions
          set on_hand_quantity=on_hand_quantity,updated_at=now()
          where id=$1::uuid and business_id=$2::uuid`, [position.id, tenant.businessId]);
        await tx.query(`insert into public.stock_movements(
          business_id,inventory_position_id,product_id,location_id,movement_type,quantity_delta,
          on_hand_before,on_hand_after,reserved_after,available_after,actor_id,operation_namespace,idempotency_key
        ) values($1::uuid,$2::uuid,$3::uuid,$4::uuid,'ADJUSTMENT_GAIN'::public.stock_movement_type,1,
          $5::bigint,$6::bigint,$7::bigint,$8::bigint,$9::uuid,'inventory.adjust-stock',$10)`, [
          tenant.businessId, position.id, tenant.productA, tenant.locationId,
          fabricatedOnHandBefore.toString(), onHand.toString(), reserved.toString(),
          (onHand - reserved).toString(), tenant.actors.MANAGER, randomUUID(),
        ]);
      });
    } catch (error) {
      observedCode = postgresErrorCode(error);
    }

    expect(observedCode).toBe("23514");
    expect(await tenant.stock()).toEqual({
      on_hand: onHand.toString(),
      reserved: reserved.toString(),
      available: (onHand - reserved).toString(),
    });
  });

  it("rejects an application OnHand transition after RESET ROLE without StockMovement", async () => {
    const position = (await fixture.admin.sql`select id::text, on_hand_quantity::text as on_hand,
      reserved_quantity::text as reserved from public.inventory_positions
      where business_id=${tenant.businessId}::uuid and product_id=${tenant.productA}::uuid
        and location_id=${tenant.locationId}::uuid`)[0]!;
    const before = await tenant.stock();
    const beforeCounts = await tenant.counts();
    const beforeEvidence = (await fixture.admin.sql`select count(*)::int as n
      from public.inventory_position_transition_evidence_4g
      where business_id=${tenant.businessId}::uuid`)[0]!;

    let observedCode: string | undefined;
    try {
      await tenant.transactions.withinActorTransaction(tenant.actors.MANAGER, async (tx) => {
        await tx.query("select set_config('request.inventory_internal_operation','inventory.adjust-stock',true)");
        await tx.query(`update public.inventory_positions
          set on_hand_quantity=on_hand_quantity+1,updated_at=now()
          where id=$1::uuid and business_id=$2::uuid`, [position.id, tenant.businessId]);
        await tx.query("RESET ROLE");
      });
    } catch (error) {
      observedCode = postgresErrorCode(error);
    }

    const after = await tenant.stock();
    const afterCounts = await tenant.counts();
    const afterEvidence = (await fixture.admin.sql`select count(*)::int as n
      from public.inventory_position_transition_evidence_4g
      where business_id=${tenant.businessId}::uuid`)[0]!;

    expect({
      code: sqlStateOrCommitted(observedCode),
      on_hand: after.on_hand,
      movement_count: afterCounts.stock_movements,
      evidence_count: Number(afterEvidence.n),
    }).toEqual({
      code: "23514",
      on_hand: before.on_hand,
      movement_count: beforeCounts.stock_movements,
      evidence_count: Number(beforeEvidence.n),
    });
  });

  it("consumes a completed obligation after RESET ROLE", async () => {
    const position = (await fixture.admin.sql`select id::text, on_hand_quantity::text as on_hand,
      reserved_quantity::text as reserved from public.inventory_positions
      where business_id=${tenant.businessId}::uuid and product_id=${tenant.productA}::uuid
        and location_id=${tenant.locationId}::uuid`)[0]!;
    const onHand = BigInt(String(position.on_hand));
    const reserved = BigInt(String(position.reserved));
    const beforeCounts = await tenant.counts();

    await tenant.transactions.withinActorTransaction(tenant.actors.MANAGER, async (tx) => {
      await tx.query("select set_config('request.inventory_internal_operation','inventory.adjust-stock',true)");
      await tx.query(`update public.inventory_positions
        set on_hand_quantity=on_hand_quantity+1,updated_at=now()
        where id=$1::uuid and business_id=$2::uuid`, [position.id, tenant.businessId]);
      await tx.query(`insert into public.stock_movements(
        business_id,inventory_position_id,product_id,location_id,movement_type,quantity_delta,
        on_hand_before,on_hand_after,reserved_after,available_after,actor_id,operation_namespace,idempotency_key
      ) values($1::uuid,$2::uuid,$3::uuid,$4::uuid,'ADJUSTMENT_GAIN'::public.stock_movement_type,1,
        $5::bigint,$6::bigint,$7::bigint,$8::bigint,$9::uuid,'inventory.adjust-stock',$10)`, [
        tenant.businessId, position.id, tenant.productA, tenant.locationId,
        onHand.toString(), (onHand + BigInt(1)).toString(), reserved.toString(),
        ((onHand + BigInt(1)) - reserved).toString(), tenant.actors.MANAGER, randomUUID(),
      ]);
      await tx.query("RESET ROLE");
    });

    const after = await tenant.stock();
    const afterCounts = await tenant.counts();
    const evidence = (await fixture.admin.sql`select count(*)::int as n
      from public.inventory_position_transition_evidence_4g
      where business_id=${tenant.businessId}::uuid`)[0]!;
    expect(after).toEqual({
      on_hand: (onHand + BigInt(1)).toString(),
      reserved: reserved.toString(),
      available: ((onHand + BigInt(1)) - reserved).toString(),
    });
    expect(afterCounts.stock_movements).toBe(beforeCounts.stock_movements + 1);
    expect(Number(evidence.n)).toBe(0);
  });

  it("separates unauthorized direct Inventory and audit writes from trusted invariant failures", async () => {
    const position = (await fixture.admin.sql`select id::text, on_hand_quantity::text as on_hand,
      reserved_quantity::text as reserved from public.inventory_positions
      where business_id=${tenant.businessId}::uuid and product_id=${tenant.productA}::uuid
        and location_id=${tenant.locationId}::uuid`)[0]!;
    const onHand = BigInt(String(position.on_hand));
    const reserved = BigInt(String(position.reserved));
    const nextOnHand = onHand + BigInt(1);
    const nextAvailable = nextOnHand - reserved;

    await rejected(tenant.transactions.withinActorTransaction(tenant.actors.MANAGER, (tx) => tx.query(`update public.inventory_positions
      set on_hand_quantity=on_hand_quantity+1,updated_at=now()
      where id=$1::uuid and business_id=$2::uuid`, [position.id, tenant.businessId])), ["42501"]);

    await rejected(tenant.transactions.withinActorTransaction(tenant.actors.MANAGER, async (tx) => {
      await tx.query("select set_config('request.inventory_internal_operation','inventory.adjust-stock',true)");
      await tx.query(`update public.inventory_positions
        set on_hand_quantity=on_hand_quantity+1,updated_at=now()
        where id=$1::uuid and business_id=$2::uuid`, [position.id, tenant.businessId]);
    }), ["23514"]);

    const oldMovementId = randomUUID();
    await fixture.admin.sql`insert into public.stock_movements(
      id,business_id,inventory_position_id,product_id,location_id,movement_type,quantity_delta,
      on_hand_before,on_hand_after,reserved_after,available_after,actor_id,operation_namespace,idempotency_key
    ) values(${oldMovementId}::uuid,${tenant.businessId}::uuid,${position.id}::uuid,${tenant.productA}::uuid,
      ${tenant.locationId}::uuid,'ADJUSTMENT_GAIN'::public.stock_movement_type,1,
      ${onHand.toString()}::bigint,${nextOnHand.toString()}::bigint,${reserved.toString()}::bigint,
      ${nextAvailable.toString()}::bigint,${tenant.actors.MANAGER}::uuid,'inventory.adjust-stock',${randomUUID()})`;
    try {
      await rejected(tenant.transactions.withinActorTransaction(tenant.actors.MANAGER, async (tx) => {
        await tx.query("select set_config('request.inventory_internal_operation','inventory.adjust-stock',true)");
        await tx.query(`update public.inventory_positions
          set on_hand_quantity=on_hand_quantity+1,updated_at=now()
          where id=$1::uuid and business_id=$2::uuid`, [position.id, tenant.businessId]);
      }), ["23514"]);
    } finally {
      await fixture.admin.sql`delete from public.stock_movements where id=${oldMovementId}::uuid`;
    }

    await rejected(tenant.transactions.withinActorTransaction(tenant.actors.MANAGER, async (tx) => {
      await tx.query("select set_config('request.inventory_internal_operation','inventory.adjust-stock',true)");
      await tx.query(`insert into public.stock_movements(
        business_id,inventory_position_id,product_id,location_id,movement_type,quantity_delta,
        on_hand_before,on_hand_after,reserved_after,available_after,actor_id,operation_namespace,idempotency_key
      ) values($1::uuid,$2::uuid,$3::uuid,$4::uuid,'ADJUSTMENT_GAIN'::public.stock_movement_type,1,
        $5::bigint,$6::bigint,$7::bigint,$8::bigint,$9::uuid,'inventory.adjust-stock',$10)`, [
        tenant.businessId, position.id, tenant.productA, tenant.locationId,
        onHand.toString(), nextOnHand.toString(), reserved.toString(), nextAvailable.toString(),
        tenant.actors.MANAGER, randomUUID(),
      ]);
    }), ["23514"]);

    await rejected(tenant.transactions.withinActorTransaction(tenant.actors.MANAGER, (tx) => tx.query(`insert into public.idempotency_records(
      business_id,operation_namespace,idempotency_key,request_fingerprint,actor_id
    ) values($1::uuid,'sales.create-return',$2,'{}',$3::uuid)`, [
      tenant.businessId, randomUUID(), tenant.actors.MANAGER,
    ])), ["42501"]);

    await rejected(tenant.transactions.withinActorTransaction(tenant.actors.MANAGER, (tx) => tx.query(`insert into public.outbox_events(
      id,business_id,aggregate_type,aggregate_id,event_type,payload,actor_id,operation_namespace,idempotency_key
    ) values($1::uuid,$2::uuid,'ORDER',$3::uuid,'forged.v1','{}'::jsonb,$4::uuid,'sales.create-return',$5)`, [
      randomUUID(), tenant.businessId, randomUUID(), tenant.actors.MANAGER, randomUUID(),
    ])), ["42501"]);

    await rejected(tenant.transactions.withinActorTransaction(tenant.actors.MANAGER, async (tx) => {
      await tx.query("select set_config('request.inventory_internal_operation','inventory.receive-stock',true)");
      await tx.query(`insert into public.idempotency_records(
        business_id,operation_namespace,idempotency_key,request_fingerprint,actor_id
      ) values($1::uuid,'inventory.receive-stock',$2,'{}',$3::uuid)`, [
        tenant.businessId, randomUUID(), tenant.actors.CASHIER,
      ]);
    }), ["42501"]);

    await rejected(tenant.transactions.withinActorTransaction(tenant.actors.MANAGER, async (tx) => {
      await tx.query("select set_config('request.inventory_internal_operation','inventory.receive-stock',true)");
      await tx.query(`insert into public.outbox_events(
        id,business_id,aggregate_type,aggregate_id,event_type,payload,actor_id,operation_namespace,idempotency_key
      ) values($1::uuid,$2::uuid,'INVENTORY',$3::uuid,'forged.v1','{}'::jsonb,$4::uuid,'inventory.receive-stock',$5)`, [
        randomUUID(), tenant.businessId, randomUUID(), tenant.actors.CASHIER, randomUUID(),
      ]);
    }), ["42501"]);

    expect(await tenant.stock()).toEqual({ on_hand: String(onHand), reserved: String(reserved), available: String(onHand - reserved) });
  });

  it("rejects duplicate restock, wrong quantity/source, and Cashier forged consumption marker", async () => {
    const result = await returned(true);
    await commands().inspect.execute({ ...result, sellableQuantity: BigInt(1), unsellableQuantity: BigInt(0), idempotencyKey: randomUUID() });
    const movement = (await fixture.admin.sql`select id::text from public.stock_movements where source_return_item_id=${result.returnItemId}::uuid`)[0]!;
    const before = await tenant.stock();
    await rejected(asActor("MANAGER", "sales.inspect-return", (tx) => cloneRestock(tx, String(movement.id), tenant.actors.MANAGER)), ["23505"]);
    await rejected(asActor("MANAGER", "sales.inspect-return", (tx) => cloneRestock(tx, String(movement.id), tenant.actors.MANAGER, { quantity: "2" })), ["23514"]);
    await rejected(asActor("MANAGER", "sales.inspect-return", (tx) => cloneRestock(tx, String(movement.id), tenant.actors.MANAGER, { returnId: randomUUID() })), ["23514"]);
    await rejected(asActor("CASHIER", "sales.inspect-return", async (tx) => {
      await tx.query("select set_config('request.inventory_internal_operation','inventory.consume',true)");
      await cloneRestock(tx, String(movement.id), tenant.actors.CASHIER);
    }), ["42501"]);
    expect(await tenant.stock()).toEqual(before);
  });

  it("rejects direct over-refund approval atomically after an earlier approved refund", async () => {
    const sale = await tenant.sold();
    const request = () => commands("CASHIER").request.execute({ orderId: sale.orderId, amount: php(700), reason: "Race candidate", idempotencyKey: randomUUID() });
    const first = await request(); const second = await request();
    await commands().approve.execute({ refundRequestId: first.refundRequestId, idempotencyKey: randomUUID() });
    await rejected(asActor("MANAGER", "sales.approve-refund", async (tx) => {
      await tx.query(`update public.refund_requests set status='APPROVED',decided_by=$2::uuid,decided_at=now() where id=$1::uuid`, [second.refundRequestId, tenant.actors.MANAGER]);
      await tx.query(`insert into public.refunds(id,business_id,location_id,order_id,refund_request_id,amount_minor,amount_currency,approved_by,refunded_at)
        values($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,700,'PHP',$6::uuid,now())`,
        [randomUUID(), tenant.businessId, tenant.locationId, sale.orderId, second.refundRequestId, tenant.actors.MANAGER]);
    }), ["23514"]);
    expect((await tenant.counts()).refunds).toBe(1);
    expect((await fixture.admin.sql`select status from public.refund_requests where id=${second.refundRequestId}::uuid`)[0]!.status).toBe("PENDING");
  });

  it("hides cross-tenant Returns/refunds and denies forged cross-tenant insertion", async () => {
    const result = await returned();
    const request = await commands().request.execute({ orderId: result.orderId, amount: php(500), reason: "Private", idempotencyKey: randomUUID() });
    await commands().approve.execute({ refundRequestId: request.refundRequestId, idempotencyKey: randomUUID() });
    const outsider = await fixture.tenant();
    await outsider.transactions.withinActorTransaction(outsider.actors.OWNER, async (tx) => {
      for (const table of ["returns", "return_items", "refund_requests", "refunds"]) {
        expect(await tx.query(`select * from public.${table} where business_id=$1::uuid`, [tenant.businessId])).toEqual([]);
      }
    });
    await rejected(outsider.transactions.withinActorTransaction(outsider.actors.OWNER, async (tx) => {
      await tx.query("select set_config('request.sales_internal_operation','sales.create-return',true)");
      await tx.query(`insert into public.returns(id,business_id,location_id,order_id,reason,requested_by,recorded_at)
        values($1::uuid,$2::uuid,$3::uuid,$4::uuid,'Forged scope',auth.uid(),now())`,
        [randomUUID(), tenant.businessId, tenant.locationId, result.orderId]);
    }));
  });

  it("keeps Return quantity, Refund facts, and original Payments immutable even through direct SQL", async () => {
    const result = await returned();
    const request = await commands().request.execute({ orderId: result.orderId, amount: php(500), reason: "Refund", idempotencyKey: randomUUID() });
    await commands().approve.execute({ refundRequestId: request.refundRequestId, idempotencyKey: randomUUID() });
    const denyForgedMarkerWrite = async (statement: string) => {
      await rejected(fixture.admin.sql.begin(async (tx) => {
        await tx`select set_config('request.jwt.claim.sub',${tenant.actors.OWNER},true)`;
        await tx`select set_config('request.sales_internal_operation','sales.approve-refund',true)`;
        await tx.unsafe(statement, [result.orderId]);
      }), ["23514", "42501"]);
    };
    for (const statement of [
      "update public.return_items set quantity=quantity+1 where order_id=$1::uuid",
      "update public.refunds set amount_minor=amount_minor+1 where order_id=$1::uuid",
      "delete from public.refunds where order_id=$1::uuid",
      "update public.payments set amount_minor=amount_minor-1 where order_id=$1::uuid",
    ]) {
      await denyForgedMarkerWrite(statement);
    }
    expect((await fixture.admin.sql`select amount_minor::text as amount from public.payments where order_id=${result.orderId}::uuid`)[0]!.amount).toBe("1000");
  });
});
