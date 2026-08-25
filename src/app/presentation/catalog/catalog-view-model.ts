export type CatalogItemKind = "PRODUCT" | "BUNDLE";
export type CatalogItemStatus = "ACTIVE" | "INACTIVE" | "ARCHIVED";
export type CatalogWorkspaceState = "READY" | "LOADING" | "EMPTY" | "ERROR";

export interface CatalogMediaViewModel {
  readonly id: string;
  readonly alt: string;
  readonly position: number;
  readonly isPrimary: boolean;
  readonly tone: "BLUE" | "GREEN" | "AMBER" | "VIOLET" | "SLATE";
}

export interface CatalogItemListViewModel {
  readonly id: string;
  readonly kind: CatalogItemKind;
  readonly name: string;
  readonly subtitle: string;
  readonly sku: string;
  readonly status: CatalogItemStatus;
  readonly retailPriceLabel: string;
  readonly technicianPriceLabel: string;
  readonly acquisitionCostLabel: string;
  readonly retailPriceInput: string;
  readonly technicianPriceInput: string;
  readonly acquisitionCostInput: string;
  readonly media: readonly CatalogMediaViewModel[];
  readonly componentSummary?: string;
}

export interface CatalogActorViewModel {
  readonly displayName: string;
  readonly roleLabel: "Owner" | "Manager" | "Cashier";
  readonly initials: string;
}

export interface CatalogActionVisibilityViewModel {
  /** Presentation convenience only. Backend capability checks remain authoritative. */
  readonly canCreateProduct: boolean;
  /** Presentation convenience only. Backend capability checks remain authoritative. */
  readonly canCreateBundle: boolean;
  /** Presentation convenience only. Backend capability checks remain authoritative. */
  readonly canArchiveCatalogItem: boolean;
  /** Presentation convenience only. Backend capability checks remain authoritative. */
  readonly canManagePricing: boolean;
}

export interface CatalogWorkspaceViewModel {
  readonly state: CatalogWorkspaceState;
  readonly businessName: string;
  readonly actor: CatalogActorViewModel;
  readonly actions: CatalogActionVisibilityViewModel;
  readonly items: readonly CatalogItemListViewModel[];
  readonly errorMessage?: string;
  readonly businessId?: string;
  readonly locationId?: string;
}

export interface CatalogMutationState {
  readonly status: "IDLE" | "SUCCESS" | "ERROR";
  readonly message?: string;
}

export type CatalogMutationAction = (
  previous: CatalogMutationState,
  formData: FormData,
) => Promise<CatalogMutationState>;

export interface CatalogWorkspaceActions {
  readonly createProduct: CatalogMutationAction;
  readonly createBundle: CatalogMutationAction;
  readonly archiveProduct: CatalogMutationAction;
  readonly archiveBundle: CatalogMutationAction;
  readonly updateProductPricing: CatalogMutationAction;
  readonly updateBundlePricing: CatalogMutationAction;
}
