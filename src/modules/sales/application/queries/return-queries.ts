import { Capability, hasCapability } from "../../../organization";
import type { ExecutionContext } from "../../../../shared/primitives/execution-context";
import type { BusinessId, LocationId } from "../../../../shared/primitives/identifiers";
import type { TransactionContext, TransactionManager } from "../../../../shared/primitives/transaction";

export type ReturnItemState = "RECORDED" | "RECEIVED" | "INSPECTED";
export interface ReturnScope { readonly businessId: BusinessId; readonly locationId: LocationId }
export type ReturnRefundStatus = "NONE" | "PENDING" | "APPROVED" | "REJECTED";
export type ReturnTargetType = "PRODUCT" | "BUNDLE";
export type HistoricalBundleSource = "ORDER_ITEM_SNAPSHOT" | "LEGACY_SALE_MOVEMENTS";
export interface HistoricalComponentView {
  readonly productId: string;
  readonly requiredQuantity: string;
}
export interface RefundSummary {
  readonly totalAmount: string; readonly paidAmount: string; readonly refundedAmount: string; readonly netPaidAmount: string;
  readonly refundableAmount: string; readonly outstandingAmount: string;
  readonly paymentStatus: string; readonly refundStatus: "NONE" | "PARTIALLY_REFUNDED" | "REFUNDED";
}
export interface ReturnableItem {
  readonly id: string; readonly name: string; readonly sku: string; readonly targetType: "PRODUCT" | "BUNDLE";
  readonly soldQuantity: string; readonly returnedQuantity: string; readonly remainingQuantity: string;
  readonly historicalComponents: readonly HistoricalComponentView[] | null;
  readonly historicalBundleSource: HistoricalBundleSource | null;
}
export interface RefundRequestView {
  readonly id: string; readonly amount: string; readonly reason: string; readonly status: "PENDING" | "APPROVED" | "REJECTED";
  readonly requestedBy: string; readonly requestedAt: string; readonly decidedBy: string | null; readonly decidedAt: string | null;
  readonly returnId: string | null; readonly returnItemId: string | null;
}
export interface ReturnableOrder extends RefundSummary {
  readonly id: string; readonly channel: string; readonly fulfillmentStatus: string;
  readonly items: readonly ReturnableItem[]; readonly refundRequests: readonly RefundRequestView[];
}
export interface ReturnRow {
  readonly id: string; readonly returnItemId: string; readonly orderId: string; readonly orderItemId: string;
  readonly channel: string; readonly name: string; readonly sku: string; readonly targetType: ReturnTargetType;
  readonly quantity: string; readonly state: ReturnItemState;
  readonly receivedAt: string | null; readonly inspectedAt: string | null;
  readonly receivedByLabel: string | null; readonly inspectedByLabel: string | null;
  readonly sellableQuantity: string | null; readonly unsellableQuantity: string | null; readonly refundStatus: ReturnRefundStatus;
  readonly inspectionNote: string | null;
  readonly historicalComponents: readonly HistoricalComponentView[] | null;
  readonly historicalBundleSource: HistoricalBundleSource | null;
}
export interface ReturnDetail {
  readonly id: string; readonly reason: string; readonly requestedBy: string; readonly recordedByLabel: string; readonly recordedAt: string;
  readonly items: readonly ReturnRow[]; readonly order: ReturnableOrder;
}
export interface ReturnList { readonly rows: readonly ReturnRow[]; readonly page: number; readonly hasNextPage: boolean }
export interface ReturnQueryRepository {
  list(scope: ReturnScope, state: ReturnItemState | undefined, search: string, page: number): Promise<ReturnList>;
  getDetail(scope: ReturnScope, returnId: string): Promise<ReturnDetail | null>;
  getOrderReturnable(scope: ReturnScope, orderId: string): Promise<ReturnableOrder | null>;
}
export interface ReturnQueryRepositoryFactory { forTransaction(transaction: TransactionContext): ReturnQueryRepository }
export class ReturnQueryError extends Error {
  constructor(readonly code: "NOT_AUTHORIZED" | "NOT_FOUND" | "INVALID_FILTER" | "PERSISTENCE_FAILED") { super(code); }
}
export class SalesReturnQueryService {
  constructor(private readonly contexts: { getExecutionContext(): Promise<ExecutionContext | null> }, private readonly transactions: TransactionManager, private readonly repositories: ReturnQueryRepositoryFactory) {}
  private async read<T>(scope: ReturnScope, work: (repository: ReturnQueryRepository) => Promise<T>): Promise<T> {
    const context = await this.contexts.getExecutionContext();
    if (!context || context.businessId !== scope.businessId || context.locationId !== scope.locationId || !hasCapability(context.role, Capability.VIEW_TRANSACTION_HISTORY)) throw new ReturnQueryError("NOT_AUTHORIZED");
    try { return await this.transactions.withinActorTransaction(context.actorId, (transaction) => work(this.repositories.forTransaction(transaction))); }
    catch (error) { if (error instanceof ReturnQueryError) throw error; throw new ReturnQueryError("PERSISTENCE_FAILED"); }
  }
  async list(scope: ReturnScope & { readonly state?: ReturnItemState; readonly search?: string; readonly page?: number }): Promise<ReturnList> {
    const page = scope.page ?? 1;
    if (!Number.isSafeInteger(page) || page < 1 || (scope.search?.length ?? 0) > 100 || (scope.state && !["RECORDED", "RECEIVED", "INSPECTED"].includes(scope.state))) throw new ReturnQueryError("INVALID_FILTER");
    return await this.read(scope, (repository) => repository.list(scope, scope.state, scope.search?.trim() ?? "", page));
  }
  async getDetail(scope: ReturnScope & { readonly returnId: string }): Promise<ReturnDetail> {
    return await this.read(scope, async (repository) => { const result = await repository.getDetail(scope, scope.returnId); if (!result) throw new ReturnQueryError("NOT_FOUND"); return result; });
  }
  async getOrderReturnable(scope: ReturnScope & { readonly orderId: string }): Promise<ReturnableOrder> {
    return await this.read(scope, async (repository) => { const result = await repository.getOrderReturnable(scope, scope.orderId); if (!result) throw new ReturnQueryError("NOT_FOUND"); return result; });
  }
}
