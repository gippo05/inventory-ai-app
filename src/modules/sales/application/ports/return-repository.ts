import type { ActorId, BusinessId, LocationId } from "../../../../shared/primitives/identifiers";
import type { Money } from "../../../../shared/primitives/money";
import type { TransactionContext } from "../../../../shared/primitives/transaction";
import type {
  HistoricalBundleSource,
  HistoricalReturnComponent,
  RefundRequestStatus,
  ReturnItemState,
  ReturnTargetType,
} from "../../domain/returns";
import type { SalesRepository } from "./sales-repository";

export interface ReturnSourceItem {
  readonly id: string; readonly orderId: string; readonly targetType: ReturnTargetType;
  readonly targetId: string; readonly quantity: bigint; readonly returnedQuantity: bigint;
  readonly historicalComponents: readonly HistoricalReturnComponent[] | null;
  readonly historicalBundleSource: HistoricalBundleSource;
}
export interface ReturnRecord {
  readonly id: string; readonly businessId: BusinessId; readonly locationId: LocationId;
  readonly orderId: string; readonly reason: string; readonly requestedBy: ActorId; readonly recordedAt: Date;
}
export interface ReturnItemRecord {
  readonly id: string; readonly businessId: BusinessId; readonly locationId: LocationId;
  readonly returnId: string; readonly orderId: string; readonly orderItemId: string;
  readonly quantity: bigint; readonly state: ReturnItemState;
  readonly targetType: ReturnTargetType; readonly targetId: string;
  readonly historicalComponents: readonly HistoricalReturnComponent[] | null;
  readonly historicalBundleSource: HistoricalBundleSource;
  readonly receivedBy: ActorId | null; readonly receivedAt: Date | null;
  readonly sellableQuantity: bigint | null; readonly unsellableQuantity: bigint | null;
  readonly inspectedBy: ActorId | null; readonly inspectedAt: Date | null;
  readonly inspectionNote: string | null;
}
export interface RefundRequestRecord {
  readonly id: string; readonly businessId: BusinessId; readonly locationId: LocationId;
  readonly orderId: string; readonly returnId: string | null; readonly returnItemId: string | null;
  readonly amount: Money; readonly reason: string; readonly status: RefundRequestStatus;
  readonly requestedBy: ActorId; readonly requestedAt: Date;
  readonly decidedBy: ActorId | null; readonly decidedAt: Date | null;
}
export interface RefundRecord {
  readonly id: string; readonly businessId: BusinessId; readonly locationId: LocationId;
  readonly orderId: string; readonly refundRequestId: string;
  readonly returnId: string | null; readonly returnItemId: string | null;
  readonly amount: Money; readonly approvedBy: ActorId; readonly refundedAt: Date;
}
export interface ReturnRepository extends SalesRepository {
  listReturnSourceItems(businessId: BusinessId, orderId: string): Promise<readonly ReturnSourceItem[]>;
  createReturn(input: ReturnRecord, items: readonly ReturnItemRecord[]): Promise<void>;
  findReturnItem(businessId: BusinessId, locationId: LocationId, returnId: string, itemId: string): Promise<ReturnItemRecord | null>;
  lockReturnItem(businessId: BusinessId, locationId: LocationId, returnId: string, itemId: string): Promise<ReturnItemRecord | null>;
  receiveReturnItem(item: ReturnItemRecord, actorId: ActorId, at: Date): Promise<void>;
  inspectReturnItem(item: ReturnItemRecord, sellable: bigint, unsellable: bigint, actorId: ActorId, at: Date, note: string | null): Promise<void>;
  validateReturnLink(businessId: BusinessId, locationId: LocationId, orderId: string, returnId: string, returnItemId: string | null): Promise<boolean>;
  createRefundRequest(input: RefundRequestRecord): Promise<void>;
  findRefundRequest(businessId: BusinessId, locationId: LocationId, id: string): Promise<RefundRequestRecord | null>;
  lockRefundRequest(businessId: BusinessId, locationId: LocationId, id: string): Promise<RefundRequestRecord | null>;
  listRefundAmounts(businessId: BusinessId, orderId: string): Promise<readonly Money[]>;
  decideRefundRequest(request: RefundRequestRecord, status: "APPROVED" | "REJECTED", actorId: ActorId, at: Date): Promise<void>;
  createRefund(input: RefundRecord): Promise<void>;
}
export interface ReturnRepositoryFactory {
  forTransaction(context: TransactionContext): ReturnRepository;
}
