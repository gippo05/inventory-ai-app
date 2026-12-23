import { TransactionScopeError, type TransactionContext } from "../../../shared/primitives/transaction";
import { postgresErrorCode } from "../../../shared/infrastructure/database/postgres-error";
import {
  SalesRepositoryError,
} from "../application/ports/sales-repository";
import {
  FULFILLMENT_STATUSES,
  PAYMENT_METHODS,
  PAYMENT_TERMS,
  SALES_CHANNELS,
  type Order,
  type PaymentRecord,
} from "../domain/entities";
import { asOrderId, type OrderId } from "../domain/identifiers";
import { asBusinessId, asLocationId, type BusinessId, type LocationId } from "../../../shared/primitives/identifiers";
import { Money } from "../../../shared/primitives/money";
import type {
  ClaimSalesIdempotencyInput,
  SalesIdempotencyClaim,
  SalesOrderInsert,
  SalesOrderItemInsert,
  SalesOutboxInsert,
  SalesPaymentInsert,
  SalesRepository,
  SalesRepositoryFactory,
} from "../application/ports/sales-repository";

export class DrizzleSalesRepository implements SalesRepository {
  constructor(private readonly transaction: TransactionContext) {}

  async claimIdempotency(input: ClaimSalesIdempotencyInput): Promise<SalesIdempotencyClaim> {
    try {
      const inserted = await this.transaction.query(
        `insert into public.idempotency_records (
           business_id, operation_namespace, idempotency_key,
           request_fingerprint, actor_id
         ) values ($1::uuid, $2, $3, $4, $5::uuid)
         on conflict (business_id, operation_namespace, idempotency_key) do nothing
         returning id`,
        [input.businessId, input.operationNamespace, input.idempotencyKey, input.requestFingerprint, input.actorId],
      );
      if (inserted.length === 1) return { kind: "CLAIMED", recordId: asString(inserted[0], "id") };

      const existing = await this.transaction.query(
        `select id, request_fingerprint, outcome
           from public.idempotency_records
          where business_id = $1::uuid
            and operation_namespace = $2
            and idempotency_key = $3
          for update`,
        [input.businessId, input.operationNamespace, input.idempotencyKey],
      );
      const row = existing[0];
      if (!row) throw new SalesRepositoryError("PERSISTENCE_FAILED");
      const requestFingerprint = asString(row, "request_fingerprint");
      if (requestFingerprint !== input.requestFingerprint) throw new SalesRepositoryError("IDEMPOTENCY_CONFLICT");
      if (row.outcome === null || row.outcome === undefined) throw new SalesRepositoryError("INVALID_STATE");
      return {
        kind: "COMMITTED",
        record: { id: asString(row, "id"), requestFingerprint, outcome: row.outcome },
      };
    } catch (error) {
      mapDatabaseError(error);
    }
  }

  async completeIdempotency(recordId: string, outcome: unknown): Promise<void> {
    try {
      const rows = await this.transaction.query(
        `update public.idempotency_records
            set outcome = $2::jsonb,
                committed_at = now()
          where id = $1::uuid
          returning id`,
        [recordId, JSON.stringify(outcome)],
      );
      if (rows.length !== 1) throw new SalesRepositoryError("PERSISTENCE_FAILED");
    } catch (error) {
      mapDatabaseError(error);
    }
  }

  async createOrder(input: SalesOrderInsert): Promise<void> {
    try {
      await this.transaction.query(
        `insert into public.orders (
           id, business_id, location_id, channel, payment_terms,
           fulfillment_status, total_amount_minor, total_amount_currency,
           created_by, created_at, fulfilled_at
         ) values (
           $1::uuid, $2::uuid, $3::uuid, $4::public.sales_channel,
           $5::public.payment_terms, $6::public.order_fulfillment_status,
           $7::bigint, $8, $9::uuid, $10::timestamptz, $11::timestamptz
         )`,
        [
          input.id,
          input.businessId,
          input.locationId,
          input.channel,
          input.paymentTerms,
          input.fulfillmentStatus,
          input.totalAmount.minorUnits,
          input.totalAmount.currency,
          input.createdBy,
          input.createdAt.toISOString(),
          input.fulfilledAt?.toISOString() ?? null,
        ],
      );
    } catch (error) {
      mapDatabaseError(error);
    }
  }

  async createOrderItems(input: readonly SalesOrderItemInsert[]): Promise<void> {
    if (input.length === 0) throw new SalesRepositoryError("INVALID_STATE");
    try {
      for (const item of input) {
        await this.transaction.query(
          `insert into public.order_items (
             id, business_id, order_id, target_type, target_id,
             name_snapshot, sku_snapshot, quantity, selected_price_tier,
             base_unit_price_minor, base_unit_price_currency,
             manual_discount_per_unit_minor, manual_discount_per_unit_currency,
             final_unit_price_minor, final_unit_price_currency,
             line_total_minor, line_total_currency,
             bundle_components_snapshot,
             unit_cost_snapshot_minor, unit_cost_snapshot_currency, created_at
           ) values (
             $1::uuid, $2::uuid, $3::uuid, $4::public.order_item_target_type,
             $5::uuid, $6, $7, $8::bigint, $9::public.price_tier,
             $10::bigint, $11, $12::bigint, $13, $14::bigint, $15,
             $16::bigint, $17, $18::jsonb, $19::bigint, $20, $21::timestamptz
           )`,
          [
            item.id,
            item.businessId,
            item.orderId,
            item.targetType,
            item.targetId,
            item.nameSnapshot,
            item.skuSnapshot,
            item.quantity,
            item.selectedPriceTier,
            item.baseUnitPrice.minorUnits,
            item.baseUnitPrice.currency,
            item.manualDiscountPerUnit.minorUnits,
            item.manualDiscountPerUnit.currency,
            item.finalUnitPrice.minorUnits,
            item.finalUnitPrice.currency,
            item.lineTotal.minorUnits,
            item.lineTotal.currency,
            item.bundleComponentsSnapshot === null
              ? null
              : JSON.stringify(item.bundleComponentsSnapshot.map((component) => ({
                productId: component.productId,
                requiredQuantity: component.requiredQuantity.toString(),
              }))),
            item.unitCostSnapshot?.minorUnits ?? null,
            item.unitCostSnapshot?.currency ?? null,
            item.createdAt.toISOString(),
          ],
        );
      }
    } catch (error) {
      mapDatabaseError(error);
    }
  }

  async createPayments(input: readonly SalesPaymentInsert[]): Promise<void> {
    if (input.length === 0) throw new SalesRepositoryError("INVALID_STATE");
    try {
      for (const payment of input) {
        await this.transaction.query(
          `insert into public.payments (
             id, business_id, order_id, method, amount_minor,
             amount_currency, external_reference, recorded_by, recorded_at
           ) values (
             $1::uuid, $2::uuid, $3::uuid, $4::public.payment_method,
             $5::bigint, $6, $7, $8::uuid, $9::timestamptz
           )`,
          [
            payment.id,
            payment.businessId,
            payment.orderId,
            payment.method,
            payment.amount.minorUnits,
            payment.amount.currency,
            payment.externalReference,
            payment.recordedBy,
            payment.recordedAt.toISOString(),
          ],
        );
      }
    } catch (error) {
      mapDatabaseError(error);
    }
  }

  async lockOrderForWholesale(businessId: BusinessId, locationId: LocationId, orderId: OrderId): Promise<Order | null> {
    try {
      const rows = await this.transaction.query(
        `select id, business_id, location_id, channel::text, payment_terms::text,
                fulfillment_status::text, total_amount_minor, total_amount_currency,
                created_by, created_at, fulfilled_at
           from public.orders
          where id = $1::uuid
            and business_id = $2::uuid
            and location_id = $3::uuid
          for update`,
        [orderId, businessId, locationId],
      );
      return rows[0] ? mapOrder(rows[0]) : null;
    } catch (error) {
      mapDatabaseError(error);
    }
  }

  async listOrderPayments(businessId: BusinessId, orderId: OrderId): Promise<readonly PaymentRecord[]> {
    try {
      const rows = await this.transaction.query(
        `select method::text, amount_minor, amount_currency, external_reference
           from public.payments
          where business_id = $1::uuid and order_id = $2::uuid
          order by recorded_at, id`,
        [businessId, orderId],
      );
      return rows.map((row) => {
        const method = asPaymentMethod(asString(row, "method"));
        return {
          method,
          amount: Money.fromMinorUnits(asBigInt(row, "amount_minor"), asString(row, "amount_currency")),
          externalReference: asNullableString(row, "external_reference"),
        };
      });
    } catch (error) {
      mapDatabaseError(error);
    }
  }

  async markWholesaleFulfilled(
    businessId: BusinessId,
    locationId: LocationId,
    orderId: OrderId,
    fulfilledAt: Date,
  ): Promise<void> {
    try {
      const rows = await this.transaction.query(
        `update public.orders
            set fulfillment_status = 'FULFILLED'::public.order_fulfillment_status,
                fulfilled_at = $4::timestamptz
          where id = $1::uuid
            and business_id = $2::uuid
            and location_id = $3::uuid
            and channel = 'WHOLESALE'::public.sales_channel
            and fulfillment_status = 'RESERVED'::public.order_fulfillment_status
          returning id`,
        [orderId, businessId, locationId, fulfilledAt.toISOString()],
      );
      if (rows.length !== 1) throw new SalesRepositoryError("INVALID_STATE");
    } catch (error) {
      mapDatabaseError(error);
    }
  }

  async markWholesaleCancelled(
    businessId: BusinessId,
    locationId: LocationId,
    orderId: OrderId,
  ): Promise<void> {
    try {
      const rows = await this.transaction.query(
        `update public.orders
            set fulfillment_status = 'CANCELLED'::public.order_fulfillment_status,
                fulfilled_at = null
          where id = $1::uuid
            and business_id = $2::uuid
            and location_id = $3::uuid
            and channel = 'WHOLESALE'::public.sales_channel
            and fulfillment_status = 'RESERVED'::public.order_fulfillment_status
          returning id`,
        [orderId, businessId, locationId],
      );
      if (rows.length !== 1) throw new SalesRepositoryError("INVALID_STATE");
    } catch (error) {
      mapDatabaseError(error);
    }
  }

  async appendOutboxEvent(input: SalesOutboxInsert): Promise<void> {
    try {
      await this.transaction.query(
        `insert into public.outbox_events (
           id, business_id, aggregate_type, aggregate_id, event_type,
           payload, actor_id, operation_namespace, idempotency_key
         ) values (
           $1::uuid, $2::uuid, $3, $4::uuid, $5,
           $6::jsonb, $7::uuid, $8, $9
         )`,
        [
          input.id,
          input.businessId,
          input.aggregateType,
          input.aggregateId,
          input.eventType,
          JSON.stringify(input.payload),
          input.actorId,
          input.operationNamespace,
          input.idempotencyKey,
        ],
      );
    } catch (error) {
      mapDatabaseError(error);
    }
  }
}

export class DrizzleSalesRepositoryFactory implements SalesRepositoryFactory {
  forTransaction(context: TransactionContext): DrizzleSalesRepository {
    return new DrizzleSalesRepository(context);
  }
}

function asString(row: Record<string, unknown> | undefined, column: string): string {
  const value = row?.[column];
  if (typeof value !== "string") throw new SalesRepositoryError("INVALID_STATE");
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

function asDate(row: Record<string, unknown>, column: string): Date {
  const value = row[column];
  if (value instanceof Date && !Number.isNaN(value.valueOf())) return value;
  if (typeof value === "string") {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.valueOf())) return parsed;
  }
  throw new SalesRepositoryError("INVALID_STATE");
}

function asSalesChannel(value: string): Order["channel"] {
  const channel = SALES_CHANNELS.find((entry) => entry === value);
  if (channel) return channel;
  throw new SalesRepositoryError("INVALID_STATE");
}

function asPaymentTerms(value: string): Order["paymentTerms"] {
  const term = PAYMENT_TERMS.find((entry) => entry === value);
  if (term) return term;
  throw new SalesRepositoryError("INVALID_STATE");
}

function asFulfillmentStatus(value: string): Order["fulfillmentStatus"] {
  const status = FULFILLMENT_STATUSES.find((entry) => entry === value);
  if (status) return status;
  throw new SalesRepositoryError("INVALID_STATE");
}

function asPaymentMethod(value: string): PaymentRecord["method"] {
  const method = PAYMENT_METHODS.find((entry) => entry === value);
  if (method) return method;
  throw new SalesRepositoryError("INVALID_STATE");
}

function mapOrder(row: Record<string, unknown>): Order {
  return {
    id: asOrderId(asString(row, "id")),
    businessId: asBusinessId(asString(row, "business_id")),
    locationId: asLocationId(asString(row, "location_id")),
    channel: asSalesChannel(asString(row, "channel")),
    paymentTerms: asPaymentTerms(asString(row, "payment_terms")),
    fulfillmentStatus: asFulfillmentStatus(asString(row, "fulfillment_status")),
    totalAmount: Money.fromMinorUnits(asBigInt(row, "total_amount_minor"), asString(row, "total_amount_currency")),
    createdBy: asString(row, "created_by"),
    createdAt: asDate(row, "created_at"),
    fulfilledAt: row.fulfilled_at === null || row.fulfilled_at === undefined ? null : asDate(row, "fulfilled_at"),
  };
}

function mapDatabaseError(error: unknown): never {
  if (error instanceof SalesRepositoryError || error instanceof TransactionScopeError) throw error;
  const code = postgresErrorCode(error) ?? "";
  if (code === "42501") throw new SalesRepositoryError("NOT_AUTHORIZED", true, { cause: error });
  if (code === "23514" || code === "22P02" || code === "23503") throw new SalesRepositoryError("INVALID_STATE", true, { cause: error });
  throw new SalesRepositoryError("PERSISTENCE_FAILED", true, { cause: error });
}
