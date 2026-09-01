import type { MoneySnapshot } from "../../../shared/primitives/money";

export type PosTargetType = "PRODUCT" | "BUNDLE";
export type PosPriceTier = "RETAIL" | "TECHNICIAN";
export type PosPaymentMethod = "CASH" | "GCASH" | "MAYA" | "BANK_TRANSFER" | "CARD";

export type PosWorkspaceState = "LOADING" | "READY" | "EMPTY" | "ERROR";

export interface PosActorViewModel {
  readonly displayName: string;
  readonly roleLabel: "Owner" | "Manager" | "Cashier";
  readonly initials: string;
  /** Presentation convenience only. Server authorization remains authoritative. */
  readonly canApplyManualDiscount: boolean;
}

export interface PosSelectionViewModel {
  readonly businessId: string;
  readonly locationId: string;
}

export interface PosSellableViewModel {
  readonly id: string;
  readonly targetType: PosTargetType;
  readonly name: string;
  readonly sku: string;
  readonly retailPrice: MoneySnapshot | null;
  readonly technicianPrice: MoneySnapshot | null;
  readonly availableQuantity: string;
  readonly hasImage: boolean;
  readonly componentCount?: number;
}

export interface PosWorkspaceViewModel {
  readonly state: PosWorkspaceState;
  readonly businessName: string;
  readonly locationLabel: string;
  readonly actor: PosActorViewModel;
  readonly selection?: PosSelectionViewModel;
  readonly items: readonly PosSellableViewModel[];
  readonly errorMessage?: string;
}

export interface PosCartLine {
  /** Typed composite identity: PRODUCT:<id> or BUNDLE:<id>. */
  readonly key: string;
  readonly targetType: PosTargetType;
  readonly targetId: string;
  readonly item: PosSellableViewModel;
  /** Kept as text so quantity entry never relies on floating point numbers. */
  readonly quantity: string;
  readonly selectedPriceTier: PosPriceTier;
  /** The latest displayed server-read price retained as the concurrency assertion. */
  readonly expectedBaseUnitPrice: MoneySnapshot | null;
  readonly manualDiscountInput: string;
}

export interface PosCheckoutPayload {
  readonly idempotencyKey: string;
  readonly lines: readonly {
    readonly targetType: PosTargetType;
    readonly targetId: string;
    readonly quantity: string;
    readonly selectedPriceTier: PosPriceTier;
    readonly expectedBaseUnitPrice: MoneySnapshot;
    readonly manualDiscountPerUnit: MoneySnapshot | null;
  }[];
  readonly payments: readonly {
    readonly method: PosPaymentMethod;
    readonly amount: MoneySnapshot;
    readonly externalReference: string | null;
  }[];
}

export interface PosSaleResultViewModel {
  readonly orderId: string;
  readonly totalAmount: MoneySnapshot;
  readonly paidAmount: MoneySnapshot;
  readonly outstandingAmount: MoneySnapshot;
  readonly items: readonly {
    readonly targetType: PosTargetType;
    readonly targetId: string;
    readonly name: string;
    readonly sku: string;
    readonly quantity: string;
    readonly selectedPriceTier: PosPriceTier;
    readonly baseUnitPrice: MoneySnapshot;
    readonly manualDiscountPerUnit: MoneySnapshot;
    readonly finalUnitPrice: MoneySnapshot;
    readonly lineTotal: MoneySnapshot;
  }[];
  readonly payments: readonly {
    readonly method: PosPaymentMethod;
    readonly amount: MoneySnapshot;
    readonly externalReference: string | null;
  }[];
  readonly completedAt: string;
}

export type PosCheckoutErrorCode =
  | "UNAUTHENTICATED"
  | "NOT_AUTHORIZED"
  | "INVALID_QUANTITY"
  | "INVALID_CURRENCY"
  | "EMPTY_SALE"
  | "TARGET_NOT_FOUND"
  | "TARGET_INACTIVE"
  | "PRICE_NOT_CONFIGURED"
  | "PRICE_CHANGED"
  | "MANUAL_DISCOUNT_NOT_AUTHORIZED"
  | "INVALID_MANUAL_DISCOUNT"
  | "INVALID_PAYMENT_METHOD"
  | "PAYMENT_REQUIRED"
  | "INSUFFICIENT_PAYMENT"
  | "OVERPAYMENT_NOT_SUPPORTED"
  | "ZERO_TOTAL_SALE_UNSUPPORTED"
  | "INSUFFICIENT_AVAILABLE"
  | "IDEMPOTENCY_CONFLICT"
  | "INVALID_STATE"
  | "PERSISTENCE_FAILED"
  | "UNKNOWN";

export type PosCheckoutState =
  | { readonly status: "IDLE" }
  | { readonly status: "SUCCESS"; readonly result: PosSaleResultViewModel }
  | {
    readonly status: "ERROR";
    readonly code: PosCheckoutErrorCode;
    readonly message: string;
    readonly cartPreserved: true;
  };

export type PosCheckoutAction = (
  previous: PosCheckoutState,
  formData: FormData,
) => Promise<PosCheckoutState>;

export interface PosWorkspaceActions {
  readonly completePhysicalSale: PosCheckoutAction;
}
