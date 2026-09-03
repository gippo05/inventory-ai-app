import type { TransactionContext } from "../../../shared/primitives/transaction";
import { Money } from "../../../shared/primitives/money";
import type { BusinessId, LocationId } from "../../../shared/primitives/identifiers";
import {
  FULFILLMENT_STATUSES,
  PAYMENT_METHODS,
  PAYMENT_STATUSES,
  PAYMENT_TERMS,
  SALES_CHANNELS,
  type FulfillmentStatus,
  type OrderItemTargetType,
  type PaymentMethod,
  type PaymentStatus,
  type PaymentTerms,
  type PriceTier,
  type SalesChannel,
} from "../domain/entities";
import { asOrderId, asOrderItemId, asPaymentId, type OrderId } from "../domain/identifiers";
import type {
  OrderQueryFilters,
  SalesOrderDetailRecord,
  SalesOrderItemRecord,
  SalesOrderListRecord,
  SalesOrderQueryRepository,
  SalesOrderQueryRepositoryFactory,
  SalesPaymentRecord,
} from "../application/queries/order-queries";
import { SalesRepositoryError } from "../application/ports/sales-repository";
import type { ActorId, BusinessId as BrandedBusinessId, LocationId as BrandedLocationId } from "../../../shared/primitives/identifiers";

export class DrizzleSalesQueryRepository implements SalesOrderQueryRepository {
  constructor(private readonly transaction: TransactionContext) {}

  async listOrders(input: {
    readonly businessId: BusinessId;
    readonly locationId: LocationId;
    readonly filters: OrderQueryFilters;
    readonly page: number;
    readonly pageSize: number;
    readonly includeCost: boolean;
  }): Promise<{ readonly rows: readonly SalesOrderListRecord[]; readonly totalRows: number }> {
    const where = buildWhere(input.businessId, input.locationId, input.filters);
    const common = `
      with payment_totals as (
        select business_id, order_id, sum(amount_minor)::numeric as paid_minor
          from public.payments
         group by business_id, order_id
      ),
      item_totals as (
        select business_id, order_id, count(*)::int as item_count
          from public.order_items
         group by business_id, order_id
      ),
      order_summary as (
        select o.id, o.business_id, o.location_id, o.channel::text as channel,
               o.payment_terms::text as payment_terms,
               o.fulfillment_status::text as fulfillment_status,
               o.total_amount_minor, o.total_amount_currency,
               o.created_by, o.created_at, o.fulfilled_at,
               coalesce(p.paid_minor, 0)::numeric as paid_minor,
               coalesce(i.item_count, 0)::int as item_count
          from public.orders o
          left join payment_totals p on p.business_id = o.business_id and p.order_id = o.id
          left join item_totals i on i.business_id = o.business_id and i.order_id = o.id
         where o.business_id = $1::uuid and o.location_id = $2::uuid
      )
    `;
    const countRows = await this.transaction.query(
      `${common} select count(*)::int as count from order_summary s ${where.sql}`,
      where.parameters,
    );
    const totalRows = asInteger(countRows[0], "count");
    const limitPosition = where.parameters.length + 1;
    const offsetPosition = where.parameters.length + 2;
    const rows = await this.transaction.query(
      `${common}
       select s.id, s.business_id, s.location_id, s.channel, s.payment_terms,
              s.fulfillment_status, s.total_amount_minor, s.total_amount_currency,
              s.created_by, s.created_at, s.fulfilled_at, s.paid_minor,
              greatest(s.total_amount_minor::numeric - s.paid_minor, 0)::numeric as outstanding_minor,
              s.item_count,
              case
                when s.paid_minor = 0 then 'UNPAID'
                when s.paid_minor = s.total_amount_minor then 'PAID'
                when s.paid_minor < s.total_amount_minor then 'PARTIALLY_PAID'
                else 'UNPAID'
              end as payment_status
         from order_summary s
         ${where.sql}
        order by s.created_at desc, s.id desc
        limit $${limitPosition}::int offset $${offsetPosition}::int`,
      [...where.parameters, input.pageSize, (input.page - 1) * input.pageSize],
    );
    return { rows: rows.map(mapListRow), totalRows };
  }

  async getOrderDetail(input: {
    readonly businessId: BusinessId;
    readonly locationId: LocationId;
    readonly orderId: OrderId;
    readonly includeCost: boolean;
  }): Promise<SalesOrderDetailRecord | null> {
    const orderRows = await this.transaction.query(
      `with payment_totals as (
         select business_id, order_id, sum(amount_minor)::numeric as paid_minor
           from public.payments
          where business_id = $1::uuid and order_id = $3::uuid
          group by business_id, order_id
       ),
       item_totals as (
         select business_id, order_id, count(*)::int as item_count
           from public.order_items
          where business_id = $1::uuid and order_id = $3::uuid
          group by business_id, order_id
       )
       select o.id, o.business_id, o.location_id, o.channel::text as channel,
              o.payment_terms::text as payment_terms,
              o.fulfillment_status::text as fulfillment_status,
              o.total_amount_minor, o.total_amount_currency,
              o.created_by, o.created_at, o.fulfilled_at,
              coalesce(p.paid_minor, 0)::numeric as paid_minor,
              greatest(o.total_amount_minor::numeric - coalesce(p.paid_minor, 0), 0)::numeric as outstanding_minor,
              coalesce(i.item_count, 0)::int as item_count,
              case
                when coalesce(p.paid_minor, 0) = 0 then 'UNPAID'
                when coalesce(p.paid_minor, 0) = o.total_amount_minor then 'PAID'
                when coalesce(p.paid_minor, 0) < o.total_amount_minor then 'PARTIALLY_PAID'
                else 'UNPAID'
              end as payment_status
         from public.orders o
         left join payment_totals p on p.business_id = o.business_id and p.order_id = o.id
         left join item_totals i on i.business_id = o.business_id and i.order_id = o.id
        where o.id = $3::uuid and o.business_id = $1::uuid and o.location_id = $2::uuid
        limit 1`,
      [input.businessId, input.locationId, input.orderId],
    );
    const order = orderRows[0];
    if (!order) return null;

    const itemRows = await this.transaction.query(
      `select id, target_type::text as target_type, target_id, name_snapshot, sku_snapshot,
              quantity, selected_price_tier::text as selected_price_tier,
              base_unit_price_minor, base_unit_price_currency,
              manual_discount_per_unit_minor, manual_discount_per_unit_currency,
              final_unit_price_minor, final_unit_price_currency,
              line_total_minor, line_total_currency,
              case when $3::boolean then unit_cost_snapshot_minor else null end as unit_cost_snapshot_minor,
              case when $3::boolean then unit_cost_snapshot_currency else null end as unit_cost_snapshot_currency,
              bundle_components_snapshot
         from public.order_items
        where business_id = $1::uuid and order_id = $2::uuid
        order by created_at, id`,
      [input.businessId, input.orderId, input.includeCost],
    );
    const paymentRows = await this.transaction.query(
      `select id, method::text as method, amount_minor, amount_currency,
              external_reference, recorded_by, recorded_at
         from public.payments
        where business_id = $1::uuid and order_id = $2::uuid
        order by recorded_at, id`,
      [input.businessId, input.orderId],
    );

    return {
      ...mapListRow(order),
      businessId: asBusinessId(asString(order, "business_id")),
      locationId: asLocationId(asString(order, "location_id")),
      createdBy: asActorId(asString(order, "created_by")),
      items: itemRows.map((row) => mapItemRow(row)),
      payments: paymentRows.map((row) => mapPaymentRow(row)),
    };
  }
}

export class DrizzleSalesQueryRepositoryFactory implements SalesOrderQueryRepositoryFactory {
  forTransaction(context: TransactionContext): DrizzleSalesQueryRepository {
    return new DrizzleSalesQueryRepository(context);
  }
}

function buildWhere(
  businessId: BusinessId,
  locationId: LocationId,
  filters: OrderQueryFilters,
): { readonly sql: string; readonly parameters: unknown[] } {
  const parameters: unknown[] = [businessId, locationId];
  const conditions: string[] = [];
  const add = (value: unknown): string => {
    parameters.push(value);
    return `$${parameters.length}`;
  };
  if (filters.search) conditions.push(`and s.id::text ilike '%' || ${add(filters.search)} || '%'`);
  if (filters.channel) conditions.push(`and s.channel = ${add(filters.channel)}::text`);
  if (filters.fulfillmentStatus) conditions.push(`and s.fulfillment_status = ${add(filters.fulfillmentStatus)}::text`);
  if (filters.paymentTerms) conditions.push(`and s.payment_terms = ${add(filters.paymentTerms)}::text`);
  if (filters.paymentStatus) {
    const position = add(filters.paymentStatus);
    conditions.push(`and (
      (${position}::text = 'UNPAID' and s.paid_minor = 0)
      or (${position}::text = 'PARTIALLY_PAID' and s.paid_minor > 0 and s.paid_minor < s.total_amount_minor)
      or (${position}::text = 'PAID' and s.paid_minor = s.total_amount_minor)
    )`);
  }
  if (filters.fromDate) conditions.push(`and s.created_at >= ${add(filters.fromDate.toISOString())}::timestamptz`);
  if (filters.toDate) conditions.push(`and s.created_at <= ${add(filters.toDate.toISOString())}::timestamptz`);
  return {
    sql: conditions.length > 0 ? `where true\n       ${conditions.join("\n       ")}` : "",
    parameters,
  };
}

function mapListRow(row: Record<string, unknown>): SalesOrderListRecord {
  const totalAmount = readMoney(row, "total_amount_minor", "total_amount_currency");
  const paidAmount = readMoney(row, "paid_minor", "total_amount_currency");
  const outstandingAmount = readMoney(row, "outstanding_minor", "total_amount_currency");
  return {
    id: asOrderId(asString(row, "id")),
    businessId: asBusinessId(asString(row, "business_id")),
    locationId: asLocationId(asString(row, "location_id")),
    channel: asSalesChannel(asString(row, "channel")),
    fulfillmentStatus: asFulfillmentStatus(asString(row, "fulfillment_status")),
    paymentTerms: asPaymentTerms(asString(row, "payment_terms")),
    paymentStatus: asPaymentStatus(asString(row, "payment_status")),
    totalAmount,
    paidAmount,
    outstandingAmount,
    createdAt: asDate(row, "created_at"),
    fulfilledAt: row.fulfilled_at === null || row.fulfilled_at === undefined ? null : asDate(row, "fulfilled_at"),
    itemCount: asInteger(row, "item_count"),
    createdBy: asActorId(asString(row, "created_by")),
    createdByLabel: "Operator",
  };
}

function mapItemRow(row: Record<string, unknown>): SalesOrderItemRecord {
  const targetType = asTargetType(asString(row, "target_type"));
  return {
    id: asOrderItemId(asString(row, "id")),
    targetType,
    targetId: asString(row, "target_id"),
    name: asString(row, "name_snapshot"),
    sku: asString(row, "sku_snapshot"),
    quantity: asBigInt(row, "quantity"),
    selectedPriceTier: asNullablePriceTier(row, "selected_price_tier"),
    baseUnitPrice: readMoney(row, "base_unit_price_minor", "base_unit_price_currency"),
    manualDiscountPerUnit: readMoney(row, "manual_discount_per_unit_minor", "manual_discount_per_unit_currency"),
    finalUnitPrice: readMoney(row, "final_unit_price_minor", "final_unit_price_currency"),
    lineTotal: readMoney(row, "line_total_minor", "line_total_currency"),
    unitCostSnapshot: readNullableMoney(row, "unit_cost_snapshot_minor", "unit_cost_snapshot_currency"),
    bundleComponentsSnapshot: readBundleComponents(row.bundle_components_snapshot),
  };
}

function mapPaymentRow(row: Record<string, unknown>): SalesPaymentRecord {
  return {
    id: asPaymentId(asString(row, "id")),
    method: asPaymentMethod(asString(row, "method")),
    amount: readMoney(row, "amount_minor", "amount_currency"),
    externalReference: asNullableString(row, "external_reference"),
    recordedAt: asDate(row, "recorded_at"),
    recordedBy: asActorId(asString(row, "recorded_by")),
    recordedByLabel: "Operator",
  };
}

function readBundleComponents(value: unknown): SalesOrderItemRecord["bundleComponentsSnapshot"] {
  if (value === null || value === undefined) return null;
  if (!Array.isArray(value)) throw new SalesRepositoryError("INVALID_STATE");
  return value.map((entry) => {
    if (!entry || typeof entry !== "object") throw new SalesRepositoryError("INVALID_STATE");
    const record = entry as Record<string, unknown>;
    const productId = asString(record, "productId");
    const requiredQuantity = record.requiredQuantity;
    if (typeof requiredQuantity !== "string" && typeof requiredQuantity !== "number" && typeof requiredQuantity !== "bigint") {
      throw new SalesRepositoryError("INVALID_STATE");
    }
    return { productId, requiredQuantity: BigInt(requiredQuantity) };
  });
}

function readMoney(row: Record<string, unknown>, minorColumn: string, currencyColumn: string): Money {
  return Money.fromMinorUnits(asBigInt(row, minorColumn), asString(row, currencyColumn));
}

function readNullableMoney(row: Record<string, unknown>, minorColumn: string, currencyColumn: string): Money | null {
  const minor = row[minorColumn];
  const currency = row[currencyColumn];
  if (minor === null || minor === undefined) {
    if (currency !== null && currency !== undefined) throw new SalesRepositoryError("INVALID_STATE");
    return null;
  }
  if (currency === null || currency === undefined) throw new SalesRepositoryError("INVALID_STATE");
  return Money.fromMinorUnits(asBigInt(row, minorColumn), asString(row, currencyColumn));
}

function asString(row: Record<string, unknown> | undefined, column: string): string {
  const value = row?.[column];
  if (typeof value !== "string" || value.length === 0) throw new SalesRepositoryError("INVALID_STATE");
  return value;
}

function asNullableString(row: Record<string, unknown>, column: string): string | null {
  const value = row[column];
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") throw new SalesRepositoryError("INVALID_STATE");
  return value;
}

function asBigInt(row: Record<string, unknown>, column: string): bigint {
  const value = row[column];
  if (typeof value === "bigint") return value;
  if (typeof value === "string" || typeof value === "number") return BigInt(value);
  throw new SalesRepositoryError("INVALID_STATE");
}

function asInteger(row: Record<string, unknown> | undefined, column: string): number {
  const value = row?.[column];
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new SalesRepositoryError("INVALID_STATE");
  return parsed;
}

function asDate(row: Record<string, unknown>, column: string): Date {
  const value = row[column];
  if (value instanceof Date && !Number.isNaN(value.valueOf())) return value;
  if (typeof value === "string") {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.valueOf())) return parsed;
  }
  throw new SalesRepositoryError("INVALID_STATE");
}

function asSalesChannel(value: string): SalesChannel {
  if ((SALES_CHANNELS as readonly string[]).includes(value)) return value as SalesChannel;
  throw new SalesRepositoryError("INVALID_STATE");
}

function asPaymentTerms(value: string): PaymentTerms {
  if ((PAYMENT_TERMS as readonly string[]).includes(value)) return value as PaymentTerms;
  throw new SalesRepositoryError("INVALID_STATE");
}

function asFulfillmentStatus(value: string): FulfillmentStatus {
  if ((FULFILLMENT_STATUSES as readonly string[]).includes(value)) return value as FulfillmentStatus;
  throw new SalesRepositoryError("INVALID_STATE");
}

function asPaymentStatus(value: string): PaymentStatus {
  if ((PAYMENT_STATUSES as readonly string[]).includes(value)) return value as PaymentStatus;
  throw new SalesRepositoryError("INVALID_STATE");
}

function asPaymentMethod(value: string): PaymentMethod {
  if ((PAYMENT_METHODS as readonly string[]).includes(value)) return value as PaymentMethod;
  throw new SalesRepositoryError("INVALID_STATE");
}

function asTargetType(value: string): OrderItemTargetType {
  if (value === "PRODUCT" || value === "BUNDLE") return value;
  throw new SalesRepositoryError("INVALID_STATE");
}

function asNullablePriceTier(row: Record<string, unknown>, column: string): PriceTier | null {
  const value = row[column];
  if (value === null || value === undefined) return null;
  if (value === "RETAIL" || value === "TECHNICIAN") return value;
  throw new SalesRepositoryError("INVALID_STATE");
}

function asActorId(value: string): ActorId {
  return value as ActorId;
}

function asBusinessId(value: string): BrandedBusinessId {
  return value as BrandedBusinessId;
}

function asLocationId(value: string): BrandedLocationId {
  return value as BrandedLocationId;
}
