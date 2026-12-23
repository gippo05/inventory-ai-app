import type { TransactionContext } from "../../../shared/primitives/transaction";
import type {
  HistoricalBundleSource,
  HistoricalComponentView,
  RefundRequestView,
  ReturnDetail,
  ReturnItemState,
  ReturnList,
  ReturnQueryRepository,
  ReturnQueryRepositoryFactory,
  ReturnRow,
  ReturnScope,
  ReturnableItem,
  ReturnableOrder,
} from "../application/queries/return-queries";

type JsonValue = string | number | boolean | null | readonly JsonValue[] | { readonly [key: string]: JsonValue };
type Row = Record<string, unknown>;
const value = (row: Row, key: string) => String(row[key]);
const nullable = (row: Row, key: string) => row[key] === null || row[key] === undefined ? null : String(row[key]);
const time = (row: Row, key: string) => row[key] === null || row[key] === undefined ? null : new Date(String(row[key])).toISOString();

const actorLabel = (row: Row, key: string) => row[key] === null || row[key] === undefined ? null : "Operator";

const RETURN_TARGET_TYPES = ["PRODUCT", "BUNDLE"] as const;
const RETURN_ITEM_STATES = ["RECORDED", "RECEIVED", "INSPECTED"] as const;
const RETURN_REFUND_STATUSES = ["NONE", "PENDING", "APPROVED", "REJECTED"] as const;
const REFUND_REQUEST_STATUSES = ["PENDING", "APPROVED", "REJECTED"] as const;

function enumField<T extends string>(row: Row, key: string, allowed: readonly T[]): T {
  const found = allowed.find((entry) => entry === value(row, key));
  if (!found) throw new Error(`Invalid ${key} enum value`);
  return found;
}

function parseComponents(valueToParse: unknown): readonly HistoricalComponentView[] | null {
  if (valueToParse === null || valueToParse === undefined) return null;
  let parsed: unknown = valueToParse;
  if (typeof parsed === "string") {
    try { parsed = JSON.parse(parsed); } catch { throw new Error("Invalid historical component snapshot"); }
  }
  if (!Array.isArray(parsed) || parsed.length === 0) throw new Error("Invalid historical component snapshot");
  return parsed.map((component) => parseComponentEntry(component));
}

function parseComponentEntry(component: JsonValue): HistoricalComponentView {
  if (!component || typeof component !== "object" || Array.isArray(component)) throw new Error("Invalid historical component snapshot");
  // SAFETY: typeof check above guarantees a non-null, non-array object.
  const entry = component as Row;
  const productId = String(entry.productId ?? "");
  const requiredQuantity = String(entry.requiredQuantity ?? "");
  if (!productId || !/^\d+$/u.test(requiredQuantity) || BigInt(requiredQuantity) <= BigInt(0)) {
    throw new Error("Invalid historical component snapshot");
  }
  return { productId, requiredQuantity };
}

function historicalSource(row: Row): HistoricalBundleSource | null {
  const source = nullable(row, "historical_bundle_source");
  return source === "ORDER_ITEM_SNAPSHOT" || source === "LEGACY_SALE_MOVEMENTS" ? source : null;
}

function mapRow(row: Row): ReturnRow {
  return {
    id: value(row, "return_id"),
    returnItemId: value(row, "id"),
    orderId: value(row, "order_id"),
    orderItemId: value(row, "order_item_id"),
    channel: value(row, "channel"),
    name: value(row, "name_snapshot"),
    sku: value(row, "sku_snapshot"),
    targetType: enumField(row, "target_type", RETURN_TARGET_TYPES),
    quantity: value(row, "quantity"),
    state: enumField(row, "state", RETURN_ITEM_STATES),
    receivedAt: time(row, "received_at"),
    inspectedAt: time(row, "inspected_at"),
    receivedByLabel: actorLabel(row, "received_by"),
    inspectedByLabel: actorLabel(row, "inspected_by"),
    sellableQuantity: nullable(row, "sellable_quantity"),
    unsellableQuantity: nullable(row, "unsellable_quantity"),
    refundStatus: enumField(row, "refund_status", RETURN_REFUND_STATUSES),
    inspectionNote: nullable(row, "inspection_note"),
    historicalComponents: parseComponents(row.historical_components_snapshot),
    historicalBundleSource: historicalSource(row),
  };
}

const itemSelect = `select ri.*, oi.name_snapshot, oi.sku_snapshot, o.channel::text,
  case
    when exists(select 1 from public.refunds f where f.business_id=ri.business_id
      and (f.return_item_id=ri.id or f.return_id=ri.return_id)) then 'APPROVED'
    when exists(select 1 from public.refund_requests q where q.business_id=ri.business_id
      and (q.return_item_id=ri.id or q.return_id=ri.return_id) and q.status='PENDING') then 'PENDING'
    when exists(select 1 from public.refund_requests q where q.business_id=ri.business_id
      and (q.return_item_id=ri.id or q.return_id=ri.return_id) and q.status='APPROVED') then 'APPROVED'
    when exists(select 1 from public.refund_requests q where q.business_id=ri.business_id
      and (q.return_item_id=ri.id or q.return_id=ri.return_id) and q.status='REJECTED') then 'REJECTED'
    else 'NONE'
  end as refund_status
  from public.return_items ri join public.order_items oi on oi.business_id=ri.business_id and oi.id=ri.order_item_id
  join public.orders o on o.business_id=ri.business_id and o.id=ri.order_id
  where ri.business_id=$1::uuid and ri.location_id=$2::uuid`;

export class DrizzleReturnQueryRepository implements ReturnQueryRepository {
  constructor(private readonly transaction: TransactionContext) {}
  async list(scope: ReturnScope, state: ReturnItemState | undefined, search: string, page: number): Promise<ReturnList> {
    const rows = await this.transaction.query(`${itemSelect} and ($3::text is null or ri.state::text=$3::text)
      and ($4::text='' or ri.order_id::text ilike '%' || $4::text || '%' or oi.name_snapshot ilike '%' || $4::text || '%' or oi.sku_snapshot ilike '%' || $4::text || '%')
      order by ri.created_at desc, ri.id desc limit 26 offset $5::int`, [scope.businessId, scope.locationId, state ?? null, search, (page - 1) * 25]);
    return { rows: rows.slice(0, 25).map((row) => mapRow(row)), page, hasNextPage: rows.length > 25 };
  }
  async getDetail(scope: ReturnScope, returnId: string): Promise<ReturnDetail | null> {
    const headers = await this.transaction.query(`select * from public.returns where business_id=$1::uuid and location_id=$2::uuid and id=$3::uuid`, [scope.businessId, scope.locationId, returnId]);
    if (!headers[0]) return null;
    const header = headers[0];
    const rows = await this.transaction.query(`${itemSelect} and ri.return_id=$3::uuid order by ri.id`, [scope.businessId, scope.locationId, returnId]);
    const order = await this.getOrderReturnable(scope, value(header, "order_id"));
    if (!order) return null;
    return {
      id: returnId,
      reason: value(header, "reason"),
      requestedBy: "Operator",
      recordedByLabel: "Operator",
      recordedAt: time(header, "recorded_at")!,
      items: rows.map((row) => mapRow(row)),
      order,
    };
  }
  async getOrderReturnable(scope: ReturnScope, orderId: string): Promise<ReturnableOrder | null> {
    const rows = await this.transaction.query(`select o.id, o.channel::text, o.fulfillment_status::text, o.total_amount_minor,
      coalesce((select sum(p.amount_minor) from public.payments p where p.business_id=o.business_id and p.order_id=o.id),0)::text as paid,
      coalesce((select sum(f.amount_minor) from public.refunds f where f.business_id=o.business_id and f.order_id=o.id),0)::text as refunded
      from public.orders o where o.business_id=$1::uuid and o.location_id=$2::uuid and o.id=$3::uuid`, [scope.businessId, scope.locationId, orderId]);
    if (!rows[0]) return null;
    const row = rows[0]; const paid = BigInt(value(row, "paid")); const refunded = BigInt(value(row, "refunded")); const total = BigInt(value(row, "total_amount_minor"));
    const items = await this.transaction.query(`with item_history as (
      select oi.business_id, oi.id, oi.created_at, oi.name_snapshot, oi.sku_snapshot, oi.target_type::text as target_type, oi.quantity,
        oi.bundle_components_snapshot,
        public.return_historical_components(oi.business_id,oi.id) as historical_components
        from public.order_items oi
       where oi.business_id=$1::uuid and oi.order_id=$2::uuid
    )
    select item_history.*,
      coalesce((select sum(ri.quantity) from public.return_items ri where ri.business_id=item_history.business_id and ri.order_item_id=item_history.id),0)::text as returned
      from item_history
      order by item_history.created_at, item_history.id`, [scope.businessId, orderId]);
    const requests = await this.transaction.query(`select * from public.refund_requests where business_id=$1::uuid and location_id=$2::uuid and order_id=$3::uuid order by requested_at desc, id`, [scope.businessId, scope.locationId, orderId]);
    if (refunded > paid) throw new Error("Refund totals exceed actual Payments");
    const netPaid = paid - refunded;
    return {
      id: orderId,
      channel: value(row, "channel"),
      fulfillmentStatus: value(row, "fulfillment_status"),
      totalAmount: total.toString(),
      paidAmount: paid.toString(),
      refundedAmount: refunded.toString(),
      netPaidAmount: netPaid.toString(),
      refundableAmount: netPaid.toString(),
      outstandingAmount: (total > paid ? total - paid : BigInt(0)).toString(),
      paymentStatus: paid === BigInt(0) ? "UNPAID" : paid >= total ? "PAID" : "PARTIALLY_PAID",
      refundStatus: refunded === BigInt(0) ? "NONE" : refunded === paid ? "REFUNDED" : "PARTIALLY_REFUNDED",
      items: items.map((item): ReturnableItem => {
        const sold = BigInt(value(item, "quantity"));
        const returned = BigInt(value(item, "returned"));
        if (returned > sold) throw new Error("Returned quantity exceeds sold quantity");
        const targetType = enumField(item, "target_type", RETURN_TARGET_TYPES);
        const historicalComponents = parseComponents(item.historical_components);
        return {
          id: value(item, "id"),
          name: value(item, "name_snapshot"),
          sku: value(item, "sku_snapshot"),
          targetType,
          soldQuantity: sold.toString(),
          returnedQuantity: returned.toString(),
          remainingQuantity: (sold - returned).toString(),
          historicalComponents,
          historicalBundleSource: targetType === "BUNDLE" && historicalComponents
            ? item.bundle_components_snapshot !== null && item.bundle_components_snapshot !== undefined ? "ORDER_ITEM_SNAPSHOT" : "LEGACY_SALE_MOVEMENTS"
            : null,
        };
      }),
      refundRequests: requests.map((request): RefundRequestView => ({
        id: value(request, "id"),
        amount: value(request, "amount_minor"),
        reason: value(request, "reason"),
        status: enumField(request, "status", REFUND_REQUEST_STATUSES),
        requestedBy: "Operator",
        requestedAt: time(request, "requested_at")!,
        decidedBy: actorLabel(request, "decided_by"),
        decidedAt: time(request, "decided_at"),
        returnId: nullable(request, "return_id"),
        returnItemId: nullable(request, "return_item_id"),
      })),
    };
  }
}
export class DrizzleReturnQueryRepositoryFactory implements ReturnQueryRepositoryFactory {
  forTransaction(transaction: TransactionContext): DrizzleReturnQueryRepository { return new DrizzleReturnQueryRepository(transaction); }
}
