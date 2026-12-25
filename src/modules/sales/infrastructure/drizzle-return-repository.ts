import { asActorId, type ActorId, type BusinessId, type LocationId } from "../../../shared/primitives/identifiers";
import { TransactionScopeError, type TransactionContext } from "../../../shared/primitives/transaction";
import { Money } from "../../../shared/primitives/money";
import { postgresErrorCode } from "../../../shared/infrastructure/database/postgres-error";
import { SalesRepositoryError } from "../application/ports/sales-repository";
import type {
  RefundRecord,
  RefundRequestRecord,
  ReturnItemRecord,
  ReturnRecord,
  ReturnRepository,
  ReturnRepositoryFactory,
  ReturnSourceItem,
} from "../application/ports/return-repository";
import { HISTORICAL_BUNDLE_SOURCES, REFUND_REQUEST_STATUSES, RETURN_ITEM_STATES, RETURN_TARGET_TYPES, type HistoricalReturnComponent } from "../domain/returns";
import { DrizzleSalesRepository } from "./drizzle-sales-repository";

export class DrizzleReturnRepository extends DrizzleSalesRepository implements ReturnRepository {
  constructor(private readonly tx: TransactionContext) { super(tx); }

  private async query(sql: string, params: readonly unknown[] = []) {
    try { return await this.tx.query(sql, params); }
    catch (error) {
      if (error instanceof SalesRepositoryError) throw error;
      if (error instanceof TransactionScopeError) throw error;
      const code = postgresErrorCode(error);
      throw new SalesRepositoryError(code === "42501" ? "NOT_AUTHORIZED"
        : ["23514", "23503", "22P02", "23505"].includes(code ?? "") ? "INVALID_STATE" : "PERSISTENCE_FAILED", true, { cause: error });
    }
  }

  async listReturnSourceItems(businessId: BusinessId, orderId: string): Promise<readonly ReturnSourceItem[]> {
    const rows = await this.query(`select oi.id,oi.order_id,oi.target_type,oi.target_id,oi.quantity,
      coalesce((select sum(ri.quantity) from public.return_items ri where ri.business_id=oi.business_id and ri.order_item_id=oi.id),0) returned_quantity,
      public.return_historical_components(oi.business_id,oi.id) historical_components,
      case when oi.target_type='BUNDLE' then case when oi.bundle_components_snapshot is not null
        then 'ORDER_ITEM_SNAPSHOT' else 'LEGACY_SALE_MOVEMENTS' end else null end historical_bundle_source
      from public.order_items oi where oi.business_id=$1::uuid and oi.order_id=$2::uuid order by oi.id`, [businessId, orderId]);
    return rows.map(row => ({ id: str(row,"id"), orderId:str(row,"order_id"), targetType: enumField(str(row,"target_type"),RETURN_TARGET_TYPES),
      targetId:str(row,"target_id"), quantity:big(row,"quantity"), returnedQuantity:big(row,"returned_quantity"),
      historicalComponents:components(row.historical_components),
      historicalBundleSource: row.historical_components === null ? null : enumField(str(row,"historical_bundle_source"),HISTORICAL_BUNDLE_SOURCES) }));
  }

  async createReturn(input: ReturnRecord, items: readonly ReturnItemRecord[]): Promise<void> {
    await this.query(`insert into public.returns(id,business_id,location_id,order_id,reason,requested_by,recorded_at)
      values($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5,$6::uuid,$7::timestamptz)`,
      [input.id,input.businessId,input.locationId,input.orderId,input.reason,input.requestedBy,input.recordedAt.toISOString()]);
    for (const item of items) await this.query(`insert into public.return_items
      (id,business_id,location_id,return_id,order_id,order_item_id,target_type,target_id,quantity,state,historical_components_snapshot,historical_bundle_source)
      values($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6::uuid,$7::public.order_item_target_type,$8::uuid,$9::bigint,'RECORDED',$10::jsonb,$11)`,
      [item.id,item.businessId,item.locationId,item.returnId,item.orderId,item.orderItemId,item.targetType,item.targetId,item.quantity,
        item.historicalComponents === null ? null : JSON.stringify(item.historicalComponents),item.historicalBundleSource]);
  }
  private async readItem(businessId: BusinessId, locationId: LocationId, returnId: string, itemId: string, lock: boolean): Promise<ReturnItemRecord|null> {
    const rows = await this.query(`select ri.* from public.return_items ri
      join public.order_items oi on oi.id=ri.order_item_id and oi.business_id=ri.business_id
      where ri.business_id=$1::uuid and ri.location_id=$2::uuid and ri.return_id=$3::uuid and ri.id=$4::uuid ${lock ? "for update of ri" : ""}`,
      [businessId,locationId,returnId,itemId]);
    const row=rows[0]; if (!row) return null;
    return {id:str(row,"id"),businessId,locationId,returnId,orderId:str(row,"order_id"),orderItemId:str(row,"order_item_id"),
      quantity:big(row,"quantity"),state:enumField(str(row,"state"),RETURN_ITEM_STATES),targetType:enumField(str(row,"target_type"),RETURN_TARGET_TYPES),targetId:str(row,"target_id"),
      historicalComponents:components(row.historical_components_snapshot), historicalBundleSource:row.historical_bundle_source === null || row.historical_bundle_source === undefined ? null : enumField(str(row,"historical_bundle_source"),HISTORICAL_BUNDLE_SOURCES),
      receivedBy:nullableActor(row,"received_by"), receivedAt:nullableDate(row,"received_at"),
      sellableQuantity:nullableBig(row,"sellable_quantity"), unsellableQuantity:nullableBig(row,"unsellable_quantity"),
      inspectedBy:nullableActor(row,"inspected_by"), inspectedAt:nullableDate(row,"inspected_at"),
      inspectionNote:row.inspection_note === null || row.inspection_note === undefined ? null : String(row.inspection_note)};
  }
  findReturnItem(b:BusinessId,l:LocationId,r:string,i:string) { return this.readItem(b,l,r,i,false); }
  lockReturnItem(b:BusinessId,l:LocationId,r:string,i:string) { return this.readItem(b,l,r,i,true); }
  async receiveReturnItem(item:ReturnItemRecord, actorId:ActorId,at:Date):Promise<void> {
    const rows=await this.query(`update public.return_items set state='RECEIVED',received_by=$4::uuid,received_at=$5::timestamptz
      where id=$1::uuid and business_id=$2::uuid and location_id=$3::uuid and state='RECORDED' returning id`,
      [item.id,item.businessId,item.locationId,actorId,at.toISOString()]);
    if(rows.length!==1) throw new SalesRepositoryError("INVALID_STATE");
  }
  async inspectReturnItem(item:ReturnItemRecord,sellable:bigint,unsellable:bigint,actorId:ActorId,at:Date,note:string|null):Promise<void> {
    const rows=await this.query(`update public.return_items set state='INSPECTED',sellable_quantity=$4::bigint,unsellable_quantity=$5::bigint,
      inspected_by=$6::uuid,inspected_at=$7::timestamptz,inspection_note=$8
      where id=$1::uuid and business_id=$2::uuid and location_id=$3::uuid and state='RECEIVED' returning id`,
      [item.id,item.businessId,item.locationId,sellable,unsellable,actorId,at.toISOString(),note]);
    if(rows.length!==1) throw new SalesRepositoryError("INVALID_STATE");
  }
  async validateReturnLink(b:BusinessId,l:LocationId,o:string,r:string,i:string|null):Promise<boolean> {
    return (await this.query(`select r.id from public.returns r where r.business_id=$1::uuid and r.location_id=$2::uuid
      and r.order_id=$3::uuid and r.id=$4::uuid and ($5::uuid is null or exists(select 1 from public.return_items ri
      where ri.return_id=r.id and ri.business_id=r.business_id and ri.location_id=r.location_id
        and ri.order_id=r.order_id and ri.id=$5::uuid))`,[b,l,o,r,i])).length===1;
  }
  async createRefundRequest(input:RefundRequestRecord):Promise<void> {
    await this.query(`insert into public.refund_requests(id,business_id,location_id,order_id,return_id,return_item_id,
      amount_minor,amount_currency,reason,status,requested_by,requested_at)
      values($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6::uuid,$7::bigint,$8,$9,'PENDING',$10::uuid,$11::timestamptz)`,
      [input.id,input.businessId,input.locationId,input.orderId,input.returnId,input.returnItemId,input.amount.minorUnits,input.amount.currency,input.reason,input.requestedBy,input.requestedAt.toISOString()]);
  }
  private async readRequest(b:BusinessId,l:LocationId,id:string,lock:boolean):Promise<RefundRequestRecord|null> {
    const rows=await this.query(`select * from public.refund_requests where business_id=$1::uuid and location_id=$2::uuid and id=$3::uuid ${lock?"for update":""}`,[b,l,id]);
    const row=rows[0];if(!row)return null;
    return {id,businessId:b,locationId:l,orderId:str(row,"order_id"),returnId:row.return_id === null || row.return_id === undefined ? null : str(row,"return_id"),returnItemId:row.return_item_id === null || row.return_item_id === undefined ? null : str(row,"return_item_id"),
      amount:Money.fromMinorUnits(big(row,"amount_minor"),str(row,"amount_currency")),reason:str(row,"reason"),status:enumField(str(row,"status"),REFUND_REQUEST_STATUSES),
      requestedBy:asActorId(str(row,"requested_by")),requestedAt:new Date(strDate(row.requested_at)),
      decidedBy:nullableActor(row,"decided_by"), decidedAt:nullableDate(row,"decided_at")};
  }
  findRefundRequest(b:BusinessId,l:LocationId,id:string) {return this.readRequest(b,l,id,false);}
  lockRefundRequest(b:BusinessId,l:LocationId,id:string) {return this.readRequest(b,l,id,true);}
  async listRefundAmounts(b:BusinessId,o:string):Promise<readonly Money[]> {
    return (await this.query(`select amount_minor,amount_currency from public.refunds where business_id=$1::uuid and order_id=$2::uuid order by id`,[b,o]))
      .map(row=>Money.fromMinorUnits(big(row,"amount_minor"),str(row,"amount_currency")));
  }
  async decideRefundRequest(r:RefundRequestRecord,status:"APPROVED"|"REJECTED",actorId:ActorId,at:Date):Promise<void> {
    const rows=await this.query(`update public.refund_requests set status=$4,decided_by=$5::uuid,decided_at=$6::timestamptz
      where id=$1::uuid and business_id=$2::uuid and location_id=$3::uuid and status='PENDING' returning id`,[r.id,r.businessId,r.locationId,status,actorId,at.toISOString()]);
    if(rows.length!==1)throw new SalesRepositoryError("INVALID_STATE");
  }
  async createRefund(input:RefundRecord):Promise<void> {
    await this.query(`insert into public.refunds(id,business_id,location_id,order_id,refund_request_id,return_id,return_item_id,
      amount_minor,amount_currency,approved_by,refunded_at) values($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6::uuid,$7::uuid,$8::bigint,$9,$10::uuid,$11::timestamptz)`,
      [input.id,input.businessId,input.locationId,input.orderId,input.refundRequestId,input.returnId,input.returnItemId,
        input.amount.minorUnits,input.amount.currency,input.approvedBy,input.refundedAt.toISOString()]);
  }
}
export class DrizzleReturnRepositoryFactory implements ReturnRepositoryFactory {
  forTransaction(context:TransactionContext):DrizzleReturnRepository{return new DrizzleReturnRepository(context);}
}
function str(row:Record<string,unknown>,key:string):string {
  if(typeof row[key]!=="string")throw new SalesRepositoryError("INVALID_STATE");return row[key];
}
function enumField<T extends string>(value:string,allowed:readonly T[]):T {
  const found=allowed.find((entry)=>entry===value);
  if(!found) throw new SalesRepositoryError("INVALID_STATE");
  return found;
}
function big(row:Record<string,unknown>,key:string):bigint {return BigInt(String(row[key]));}
function strDate(value:unknown):string {return value instanceof Date?value.toISOString():String(value);}
function nullableDate(row:Record<string,unknown>,key:string):Date|null {
  return row[key] === null || row[key] === undefined ? null : new Date(strDate(row[key]));
}
function nullableActor(row:Record<string,unknown>,key:string):ActorId|null {
  const value = row[key];
  return value === null || value === undefined ? null : asActorId(String(value));
}
function nullableBig(row:Record<string,unknown>,key:string):bigint|null {
  return row[key] === null || row[key] === undefined ? null : BigInt(String(row[key]));
}
const MAX_COMPONENT_QUANTITY = BigInt("9223372036854775807");

function validateComponentQuantity(requiredQuantity: string): string {
  if (!/^\d+$/u.test(requiredQuantity)) throw new SalesRepositoryError("INVALID_STATE");
  const quantity = BigInt(requiredQuantity);
  if (quantity <= BigInt(0) || quantity > MAX_COMPONENT_QUANTITY) throw new SalesRepositoryError("INVALID_STATE");
  return requiredQuantity;
}

function parseComponent(component: unknown, seen: Set<string>): HistoricalReturnComponent {
  if (!component || typeof component !== "object" || Array.isArray(component)) {
    throw new SalesRepositoryError("INVALID_STATE");
  }
  if (!("productId" in component) || !("requiredQuantity" in component)) {
    throw new SalesRepositoryError("INVALID_STATE");
  }
  const { productId, requiredQuantity } = component;
  if (typeof productId !== "string" || typeof requiredQuantity !== "string" || productId.trim().length === 0 || productId.trim() !== productId || seen.has(productId)) {
    throw new SalesRepositoryError("INVALID_STATE");
  }
  seen.add(productId);
  return { productId, requiredQuantity: validateComponentQuantity(requiredQuantity) };
}

function components(value: unknown): readonly HistoricalReturnComponent[] | null {
  if (value === null || value === undefined) return null;
  if (!Array.isArray(value) || value.length === 0) throw new SalesRepositoryError("INVALID_STATE");
  const seen = new Set<string>();
  const parsed = value.map((component) => parseComponent(component, seen));
  return parsed.toSorted((left, right) => left.productId.localeCompare(right.productId));
}
