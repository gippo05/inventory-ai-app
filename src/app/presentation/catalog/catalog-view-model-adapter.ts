import type { BundleView, ProductView } from "../../../modules/catalog";
import type { ExecutionContext } from "../../../shared/primitives/execution-context";
import type { Money } from "../../../shared/primitives/money";
import { catalogActionsForRole } from "./catalog-presentation";
import type {
  CatalogActorViewModel,
  CatalogItemListViewModel,
  CatalogMediaViewModel,
  CatalogWorkspaceViewModel,
} from "./catalog-view-model";

const imageTones: readonly CatalogMediaViewModel["tone"][] = ["BLUE", "GREEN", "AMBER", "VIOLET", "SLATE"];

function roleLabel(role: ExecutionContext["role"]): CatalogActorViewModel["roleLabel"] {
  if (role === "OWNER") return "Owner";
  if (role === "MANAGER") return "Manager";
  return "Cashier";
}

function initials(displayName: string): string {
  const parts = displayName.trim().split(/\s+/u).filter(Boolean);
  const value = parts.slice(0, 2).map((part) => part[0]?.toUpperCase()).join("");
  return value || "U";
}

function currencyDigits(currency: string): number {
  try {
    return new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits ?? 2;
  } catch {
    return 2;
  }
}

export function formatCatalogMoney(money: Money | null): string {
  if (!money) return "Not set";
  const digits = currencyDigits(money.currency);
  const scale = BigInt(10) ** BigInt(digits);
  const negative = money.minorUnits < BigInt(0);
  const absolute = negative ? -money.minorUnits : money.minorUnits;
  const whole = absolute / scale;
  const fraction = absolute % scale;
  const wholeLabel = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 }).format(whole);
  const fractionLabel = digits === 0 ? "" : `.${fraction.toString().padStart(digits, "0")}`;
  return `${negative ? "-" : ""}${money.currency} ${wholeLabel}${fractionLabel}`;
}

export function formatCatalogMoneyInput(money: Money | null): string {
  if (!money) return "";
  const digits = currencyDigits(money.currency);
  const scale = BigInt(10) ** BigInt(digits);
  const negative = money.minorUnits < BigInt(0);
  const absolute = negative ? -money.minorUnits : money.minorUnits;
  const whole = absolute / scale;
  const fraction = digits === 0 ? "" : `.${(absolute % scale).toString().padStart(digits, "0")}`;
  return `${negative ? "-" : ""}${whole.toString()}${fraction}`;
}

function imageTone(id: string): CatalogMediaViewModel["tone"] {
  let sum = 0;
  for (const value of id) sum = (sum + (value.codePointAt(0) ?? 0)) % imageTones.length;
  return imageTones[sum] ?? "SLATE";
}

function productItem(product: ProductView, canViewCost: boolean): CatalogItemListViewModel {
  return {
    id: product.id,
    kind: "PRODUCT",
    name: product.name,
    subtitle: product.category,
    sku: product.sku,
    status: product.archivedAt ? "ARCHIVED" : product.status,
    retailPriceLabel: formatCatalogMoney(product.currentRetailPrice),
    technicianPriceLabel: formatCatalogMoney(product.currentTechnicianPrice),
    acquisitionCostLabel: canViewCost ? formatCatalogMoney(product.currentCost) : "Hidden",
    retailPriceInput: formatCatalogMoneyInput(product.currentRetailPrice),
    technicianPriceInput: formatCatalogMoneyInput(product.currentTechnicianPrice),
    acquisitionCostInput: canViewCost ? formatCatalogMoneyInput(product.currentCost) : "",
    media: product.images.map((media) => ({
      id: media.id,
      alt: `${product.name} image ${media.sortOrder + 1}`,
      position: media.sortOrder,
      isPrimary: media.isPrimary,
      tone: imageTone(media.id),
    })),
  };
}

function bundleItem(bundle: BundleView): CatalogItemListViewModel {
  const totalQuantity = bundle.components.reduce((sum, component) => sum + component.requiredQuantity, BigInt(0));
  return {
    id: bundle.id,
    kind: "BUNDLE",
    name: bundle.name,
    subtitle: "Virtual bundle definition",
    sku: bundle.sku,
    status: bundle.archivedAt ? "ARCHIVED" : bundle.status,
    retailPriceLabel: formatCatalogMoney(bundle.currentRetailPrice),
    technicianPriceLabel: formatCatalogMoney(bundle.currentTechnicianPrice),
    acquisitionCostLabel: "Not applicable",
    retailPriceInput: formatCatalogMoneyInput(bundle.currentRetailPrice),
    technicianPriceInput: formatCatalogMoneyInput(bundle.currentTechnicianPrice),
    acquisitionCostInput: "",
    componentSummary: `${bundle.components.length} ${bundle.components.length === 1 ? "component" : "components"} · ${totalQuantity.toString()} total units`,
    media: [],
  };
}

export function createCatalogWorkspaceViewModel(input: {
  readonly context: ExecutionContext;
  readonly actorDisplayName: string;
  readonly products: readonly ProductView[];
  readonly bundles: readonly BundleView[];
}): CatalogWorkspaceViewModel {
  const role = roleLabel(input.context.role);
  const canViewCost = input.context.role !== "CASHIER";
  const items = [...input.products.map((product) => productItem(product, canViewCost)), ...input.bundles.map(bundleItem)]
    .toSorted((left, right) => left.name.localeCompare(right.name));
  return {
    state: items.length === 0 ? "EMPTY" : "READY",
    businessName: `Business · ${input.context.businessId.slice(0, 8)}`,
    actor: { displayName: input.actorDisplayName, roleLabel: role, initials: initials(input.actorDisplayName) },
    actions: catalogActionsForRole(role),
    items,
    businessId: input.context.businessId,
    locationId: input.context.locationId,
  };
}

export function createCatalogErrorViewModel(message: string): CatalogWorkspaceViewModel {
  return {
    state: "ERROR",
    businessName: "Business context required",
    actor: { displayName: "Signed-in user", roleLabel: "Cashier", initials: "U" },
    actions: { canCreateProduct: false, canCreateBundle: false, canArchiveCatalogItem: false, canManagePricing: false },
    items: [],
    errorMessage: message,
  };
}
