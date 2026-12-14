import type { MoneySnapshot } from "../../../shared/primitives/money";
import type { RefundRequestView, ReturnableItem } from "../../../modules/sales";

export type OrderChannel = "PHYSICAL_STORE" | "WHOLESALE" | "SHOPEE" | "LAZADA" | "TIKTOK_SHOP";
export type OrderFulfillmentStatus = "RESERVED" | "FULFILLED" | "CANCELLED";
export type OrderPaymentTerms = "PAY_NOW" | "COD" | "CREDIT_AR";
export type OrderPaymentStatus = "UNPAID" | "PARTIALLY_PAID" | "PAID";
export type OrderPaymentMethod = "CASH" | "GCASH" | "MAYA" | "BANK_TRANSFER" | "CARD";
export type OrderTargetType = "PRODUCT" | "BUNDLE";
export type OrderPriceTier = "RETAIL" | "TECHNICIAN";

export interface OrdersActorViewModel {
  readonly displayName: string;
  readonly roleLabel: "Owner" | "Manager" | "Cashier";
  readonly initials: string;
  readonly canManageWholesale: boolean;
  readonly canViewCost: boolean;
}

export interface OrdersSelectionViewModel {
  readonly businessId: string;
  readonly locationId: string;
}

export interface OrderListRowViewModel {
  readonly id: string;
  readonly channel: OrderChannel;
  readonly fulfillmentStatus: OrderFulfillmentStatus;
  readonly paymentTerms: OrderPaymentTerms;
  readonly paymentStatus: OrderPaymentStatus;
  readonly totalAmount: MoneySnapshot;
  readonly paidAmount: MoneySnapshot;
  readonly outstandingAmount: MoneySnapshot;
  readonly createdAt: string;
  readonly fulfilledAt: string | null;
  readonly itemCount: number;
  readonly createdByLabel: string;
}

export interface OrderItemViewModel {
  readonly id: string;
  readonly targetType: OrderTargetType;
  readonly targetId: string;
  readonly name: string;
  readonly sku: string;
  readonly quantity: string;
  readonly selectedPriceTier: OrderPriceTier | null;
  readonly baseUnitPrice: MoneySnapshot;
  readonly manualDiscountPerUnit: MoneySnapshot;
  readonly finalUnitPrice: MoneySnapshot;
  readonly lineTotal: MoneySnapshot;
  /** Present only in the server-created Owner/Manager projection. */
  readonly unitCostSnapshot?: MoneySnapshot | null;
  readonly bundleComponentsSnapshot: readonly {
    readonly productId: string;
    readonly requiredQuantity: string;
  }[] | null;
}

export interface PaymentViewModel {
  readonly id: string;
  readonly method: OrderPaymentMethod;
  readonly amount: MoneySnapshot;
  readonly externalReference: string | null;
  readonly recordedAt: string;
  readonly recordedByLabel: string;
}

export interface OrderDetailViewModel extends OrderListRowViewModel {
  readonly refundSummary?: import("../../../modules/sales/application/queries/return-queries").RefundSummary;
  readonly returnableItems: readonly ReturnableItem[];
  readonly refundRequests: readonly RefundRequestView[];
  readonly businessId: string;
  readonly locationId: string;
  readonly items: readonly OrderItemViewModel[];
  readonly payments: readonly PaymentViewModel[];
  readonly canViewCost: boolean;
}

export type OrdersChannelFilter = "ALL" | OrderChannel;
export type OrdersFulfillmentFilter = "ALL" | OrderFulfillmentStatus;
export type OrdersPaymentStatusFilter = "ALL" | OrderPaymentStatus;
export type OrdersPaymentTermsFilter = "ALL" | OrderPaymentTerms;

export interface OrdersFilterViewModel {
  readonly search: string;
  readonly channel: OrdersChannelFilter;
  readonly fulfillmentStatus: OrdersFulfillmentFilter;
  readonly paymentStatus: OrdersPaymentStatusFilter;
  readonly paymentTerms: OrdersPaymentTermsFilter;
  readonly fromDate: string;
  readonly toDate: string;
}

export interface OrdersWorkspaceViewModel {
  readonly state: "READY" | "EMPTY" | "ERROR";
  readonly businessName: string;
  readonly locationLabel: string;
  readonly actor: OrdersActorViewModel;
  readonly selection?: OrdersSelectionViewModel;
  readonly rows: readonly OrderListRowViewModel[];
  readonly filters: OrdersFilterViewModel;
  readonly page: number;
  readonly pageSize: number;
  readonly totalRows: number;
  readonly hasNextPage: boolean;
  readonly errorMessage?: string;
}

export type OrderMutationAction<TState extends OrderMutationState = OrderMutationState> = (
  previous: TState,
  formData: FormData,
) => Promise<TState>;

export type OrderMutationState =
  | { readonly status: "IDLE" }
  | { readonly status: "SUCCESS"; readonly message: string }
  | { readonly status: "ERROR"; readonly code: string; readonly message: string };

export interface OrderDetailActions {
  readonly fulfillWholesale?: OrderMutationAction;
  readonly cancelWholesale?: OrderMutationAction;
  readonly recordOrderPayment?: OrderMutationAction;
}

export interface WholesaleSellableViewModel {
  readonly id: string;
  readonly targetType: OrderTargetType;
  readonly name: string;
  readonly sku: string;
  readonly availableQuantity: string;
  readonly componentSummary: string | null;
  readonly retailPrice: MoneySnapshot | null;
  readonly technicianPrice: MoneySnapshot | null;
  readonly acquisitionCost: MoneySnapshot | null;
}

export interface WholesaleWorkspaceViewModel {
  readonly state: "READY" | "EMPTY" | "ERROR";
  readonly businessName: string;
  readonly locationLabel: string;
  readonly actor: OrdersActorViewModel;
  readonly selection?: OrdersSelectionViewModel;
  readonly items: readonly WholesaleSellableViewModel[];
  readonly errorMessage?: string;
}

export type WholesaleCreateState =
  | { readonly status: "IDLE" }
  | { readonly status: "SUCCESS"; readonly orderId: string; readonly message: string }
  | { readonly status: "ERROR"; readonly code: string; readonly message: string };

export type WholesaleCreateAction = (
  previous: WholesaleCreateState,
  formData: FormData,
) => Promise<WholesaleCreateState>;

export interface WholesaleWorkspaceActions {
  readonly createWholesaleOrder: WholesaleCreateAction;
}
