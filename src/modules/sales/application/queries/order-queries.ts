import { Capability, hasCapability } from "../../../organization";
import type { ExecutionContext } from "../../../../shared/primitives/execution-context";
import type { ActorId, BusinessId, LocationId } from "../../../../shared/primitives/identifiers";
import type { Money } from "../../../../shared/primitives/money";
import type { TransactionContext, TransactionManager } from "../../../../shared/primitives/transaction";
import {
  type FulfillmentStatus,
  type OrderItemTargetType,
  type PaymentMethod,
  type PaymentStatus,
  type PaymentTerms,
  type PriceTier,
  type SalesChannel,
} from "../../domain/entities";
import type { OrderId, OrderItemId, PaymentId } from "../../domain/identifiers";

export const DEFAULT_ORDER_PAGE_SIZE = 25;
export const MAX_ORDER_PAGE_SIZE = 50;

export interface OrderQueryFilters {
  readonly search?: string;
  readonly channel?: SalesChannel;
  readonly fulfillmentStatus?: FulfillmentStatus;
  readonly paymentStatus?: PaymentStatus;
  readonly paymentTerms?: PaymentTerms;
  readonly fromDate?: Date;
  readonly toDate?: Date;
}

export interface OrderQueryRequest {
  readonly businessId: BusinessId;
  readonly locationId: LocationId;
  readonly page?: number;
  readonly pageSize?: number;
  readonly filters?: OrderQueryFilters;
}

export interface OrderListItem {
  readonly id: OrderId;
  readonly channel: SalesChannel;
  readonly fulfillmentStatus: FulfillmentStatus;
  readonly paymentTerms: PaymentTerms;
  readonly paymentStatus: PaymentStatus;
  readonly totalAmount: Money;
  readonly paidAmount: Money;
  readonly outstandingAmount: Money;
  readonly createdAt: Date;
  readonly fulfilledAt: Date | null;
  readonly itemCount: number;
  readonly createdByLabel: string;
}

export interface OrderItemView {
  readonly id: OrderItemId;
  readonly targetType: OrderItemTargetType;
  readonly targetId: string;
  readonly name: string;
  readonly sku: string;
  readonly quantity: bigint;
  readonly selectedPriceTier: PriceTier | null;
  readonly baseUnitPrice: Money;
  readonly manualDiscountPerUnit: Money;
  readonly finalUnitPrice: Money;
  readonly lineTotal: Money;
  /** Null for Cashier projections and for historical rows without a cost snapshot. */
  readonly unitCostSnapshot: Money | null;
  readonly bundleComponentsSnapshot: readonly {
    readonly productId: string;
    readonly requiredQuantity: bigint;
  }[] | null;
}

export interface PaymentView {
  readonly id: PaymentId;
  readonly method: PaymentMethod;
  readonly amount: Money;
  readonly externalReference: string | null;
  readonly recordedAt: Date;
  readonly recordedByLabel: string;
}

export interface OrderDetailView extends OrderListItem {
  readonly businessId: BusinessId;
  readonly locationId: LocationId;
  readonly items: readonly OrderItemView[];
  readonly payments: readonly PaymentView[];
  readonly canViewCost: boolean;
}

export interface OrderListPage {
  readonly rows: readonly OrderListItem[];
  readonly page: number;
  readonly pageSize: number;
  readonly totalRows: number;
  readonly hasNextPage: boolean;
}

export interface SalesOrderListRecord extends OrderListItem {
  readonly businessId: BusinessId;
  readonly locationId: LocationId;
  readonly createdBy: ActorId;
}

export interface SalesOrderItemRecord extends OrderItemView {}

export interface SalesPaymentRecord extends PaymentView {
  readonly recordedBy: ActorId;
}

export interface SalesOrderDetailRecord extends Omit<OrderDetailView, "createdByLabel" | "items" | "payments" | "canViewCost"> {
  readonly createdBy: ActorId;
  readonly items: readonly SalesOrderItemRecord[];
  readonly payments: readonly SalesPaymentRecord[];
}

export interface SalesOrderQueryRepository {
  listOrders(input: {
    readonly businessId: BusinessId;
    readonly locationId: LocationId;
    readonly filters: OrderQueryFilters;
    readonly page: number;
    readonly pageSize: number;
    readonly includeCost: boolean;
  }): Promise<{ readonly rows: readonly SalesOrderListRecord[]; readonly totalRows: number }>;
  getOrderDetail(input: {
    readonly businessId: BusinessId;
    readonly locationId: LocationId;
    readonly orderId: OrderId;
    readonly includeCost: boolean;
  }): Promise<SalesOrderDetailRecord | null>;
}

export interface SalesOrderQueryRepositoryFactory {
  forTransaction(context: TransactionContext): SalesOrderQueryRepository;
}

export type OrderQueryErrorCode =
  | "UNAUTHENTICATED"
  | "NOT_AUTHORIZED"
  | "INVALID_FILTER"
  | "ORDER_NOT_FOUND"
  | "PERSISTENCE_FAILED";

export class OrderQueryError extends Error {
  constructor(readonly code: OrderQueryErrorCode) {
    super(`Order query failed: ${code}`);
    this.name = "OrderQueryError";
  }
}

export interface SalesOrderQueryExecutionContextProvider {
  getExecutionContext(): Promise<ExecutionContext | null>;
}

export class SalesOrderQueryService {
  constructor(
    private readonly contexts: SalesOrderQueryExecutionContextProvider,
    private readonly transactions: TransactionManager,
    private readonly repositories: SalesOrderQueryRepositoryFactory,
  ) {}

  async listOrders(request: OrderQueryRequest): Promise<OrderListPage> {
    const context = await this.authorize(request.businessId, request.locationId);
    const page = validatePage(request.page);
    const pageSize = validatePageSize(request.pageSize);
    const filters = normalizeFilters(request.filters);
    try {
      const result = await this.transactions.withinActorTransaction(context.actorId, (transaction) =>
        this.repositories.forTransaction(transaction).listOrders({
          businessId: context.businessId,
          locationId: context.locationId,
          filters,
          page,
          pageSize,
          includeCost: false,
        }));
      return {
        rows: result.rows.map(({ createdBy: _createdBy, businessId: _businessId, locationId: _locationId, ...row }) => ({
          ...row,
          createdByLabel: "Operator",
        })),
        page,
        pageSize,
        totalRows: result.totalRows,
        hasNextPage: page * pageSize < result.totalRows,
      };
    } catch (error) {
      if (error instanceof OrderQueryError) throw error;
      throw new OrderQueryError("PERSISTENCE_FAILED");
    }
  }

  async getOrderDetail(input: {
    readonly businessId: BusinessId;
    readonly locationId: LocationId;
    readonly orderId: OrderId;
  }): Promise<OrderDetailView> {
    const context = await this.authorize(input.businessId, input.locationId);
    try {
      const result = await this.transactions.withinActorTransaction(context.actorId, (transaction) =>
        this.repositories.forTransaction(transaction).getOrderDetail({
          businessId: context.businessId,
          locationId: context.locationId,
          orderId: input.orderId,
          includeCost: context.role !== "CASHIER",
        }));
      if (!result) throw new OrderQueryError("ORDER_NOT_FOUND");
      const { createdBy: _createdBy, ...order } = result;
      return {
        ...order,
        createdByLabel: "Operator",
        items: result.items,
        payments: result.payments.map(({ recordedBy: _recordedBy, ...payment }) => ({
          ...payment,
          recordedByLabel: "Operator",
        })),
        canViewCost: context.role !== "CASHIER",
      };
    } catch (error) {
      if (error instanceof OrderQueryError) throw error;
      throw new OrderQueryError("PERSISTENCE_FAILED");
    }
  }

  private async authorize(businessId: BusinessId, locationId: LocationId): Promise<ExecutionContext> {
    const context = await this.contexts.getExecutionContext();
    if (!context) throw new OrderQueryError("UNAUTHENTICATED");
    if (
      context.businessId !== businessId
      || context.locationId !== locationId
      || !hasCapability(context.role, Capability.VIEW_TRANSACTION_HISTORY)
    ) {
      throw new OrderQueryError("NOT_AUTHORIZED");
    }
    return context;
  }
}

function validatePage(value: number | undefined): number {
  if (value === undefined) return 1;
  if (!Number.isSafeInteger(value) || value < 1) throw new OrderQueryError("INVALID_FILTER");
  return value;
}

function validatePageSize(value: number | undefined): number {
  if (value === undefined) return DEFAULT_ORDER_PAGE_SIZE;
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_ORDER_PAGE_SIZE) {
    throw new OrderQueryError("INVALID_FILTER");
  }
  return value;
}

function normalizeFilters(input: OrderQueryFilters | undefined): OrderQueryFilters {
  if (!input) return {};
  const search = input.search?.trim();
  if (search && search.length > 100) throw new OrderQueryError("INVALID_FILTER");
  if (input.fromDate && Number.isNaN(input.fromDate.valueOf())) throw new OrderQueryError("INVALID_FILTER");
  if (input.toDate && Number.isNaN(input.toDate.valueOf())) throw new OrderQueryError("INVALID_FILTER");
  if (input.fromDate && input.toDate && input.fromDate > input.toDate) {
    throw new OrderQueryError("INVALID_FILTER");
  }
  return {
    search: search || undefined,
    channel: input.channel,
    fulfillmentStatus: input.fulfillmentStatus,
    paymentStatus: input.paymentStatus,
    paymentTerms: input.paymentTerms,
    fromDate: input.fromDate,
    toDate: input.toDate,
  };
}
