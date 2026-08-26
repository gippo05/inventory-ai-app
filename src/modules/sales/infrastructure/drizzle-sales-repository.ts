import type { TransactionContext } from "../../../shared/primitives/transaction";
import { postgresErrorCode } from "../../../shared/infrastructure/database/postgres-error";
import {
  SalesRepositoryError,
} from "../application/ports/sales-repository";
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
             unit_cost_snapshot_minor, unit_cost_snapshot_currency, created_at
           ) values (
             $1::uuid, $2::uuid, $3::uuid, $4::public.order_item_target_type,
             $5::uuid, $6, $7, $8::bigint, $9::public.price_tier,
             $10::bigint, $11, $12::bigint, $13, $14::bigint, $15,
             $16::bigint, $17, $18::bigint, $19, $20::timestamptz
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

function mapDatabaseError(error: unknown): never {
  if (error instanceof SalesRepositoryError) throw error;
  const code = postgresErrorCode(error) ?? "";
  if (code === "42501") throw new SalesRepositoryError("NOT_AUTHORIZED", true);
  if (code === "23514" || code === "22P02" || code === "23503") throw new SalesRepositoryError("INVALID_STATE", true);
  throw new SalesRepositoryError("PERSISTENCE_FAILED", true);
}
