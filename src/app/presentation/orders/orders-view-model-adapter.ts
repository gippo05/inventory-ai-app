import {
  calculateBundleAvailability,
  type BundleView,
  type ProductView,
} from "../../../modules/catalog";
import { Capability, hasCapability } from "../../../modules/organization";
import type {
  InventorySnapshot,
  InventoryPositionQueryView,
} from "../../../modules/inventory";
import type {
  ExecutionContext,
} from "../../../shared/primitives/execution-context";
import type { Money, MoneySnapshot } from "../../../shared/primitives/money";
import type {
  OrderDetailView,
  OrderListItem,
  OrderListPage,
} from "../../../modules/sales";
import {
  actorViewModel,
  normalizeFilterForView,
} from "./orders-presentation";
import type {
  OrderDetailViewModel,
  OrderItemViewModel,
  OrderListRowViewModel,
  OrdersFilterViewModel,
  OrdersWorkspaceViewModel,
  WholesaleSellableViewModel,
  WholesaleWorkspaceViewModel,
} from "./orders-view-model";

function moneySnapshot(value: Money | null | undefined): MoneySnapshot | null {
  return value?.toSnapshot() ?? null;
}

function quantity(value: bigint): string {
  return value.toString();
}

function initialsFromId(value: string): string {
  return value.slice(0, 8);
}

function businessName(context: ExecutionContext): string {
  return `Business · ${initialsFromId(context.businessId)}`;
}

function locationLabel(context: ExecutionContext, snapshot?: InventorySnapshot): string {
  return snapshot?.locationLabel || `Location · ${initialsFromId(context.locationId)}`;
}

function selection(context: ExecutionContext) {
  return {
    businessId: context.businessId,
    locationId: context.locationId,
  };
}

function listRow(row: OrderListItem): OrderListRowViewModel {
  return {
    id: row.id,
    channel: row.channel,
    fulfillmentStatus: row.fulfillmentStatus,
    paymentTerms: row.paymentTerms,
    paymentStatus: row.paymentStatus,
    totalAmount: row.totalAmount.toSnapshot(),
    paidAmount: row.paidAmount.toSnapshot(),
    outstandingAmount: row.outstandingAmount.toSnapshot(),
    createdAt: row.createdAt.toISOString(),
    fulfilledAt: row.fulfilledAt?.toISOString() ?? null,
    itemCount: row.itemCount,
    createdByLabel: row.createdByLabel,
  };
}

function itemRow(
  item: OrderDetailView["items"][number],
  canViewCost: boolean,
): OrderItemViewModel {
  const base = {
    id: item.id,
    targetType: item.targetType,
    targetId: item.targetId,
    name: item.name,
    sku: item.sku,
    quantity: quantity(item.quantity),
    selectedPriceTier: item.selectedPriceTier,
    baseUnitPrice: item.baseUnitPrice.toSnapshot(),
    manualDiscountPerUnit: item.manualDiscountPerUnit.toSnapshot(),
    finalUnitPrice: item.finalUnitPrice.toSnapshot(),
    lineTotal: item.lineTotal.toSnapshot(),
    bundleComponentsSnapshot: item.bundleComponentsSnapshot?.map((component) => ({
      productId: component.productId,
      requiredQuantity: quantity(component.requiredQuantity),
    })) ?? null,
  } satisfies Omit<OrderItemViewModel, "unitCostSnapshot">;
  if (!canViewCost) return base;
  return { ...base, unitCostSnapshot: moneySnapshot(item.unitCostSnapshot) };
}

function detailView(order: OrderDetailView): OrderDetailViewModel {
  const row = listRow(order);
  return {
    ...row,
    businessId: order.businessId,
    locationId: order.locationId,
    items: order.items.map((item) => itemRow(item, order.canViewCost)),
    payments: order.payments.map((payment) => ({
      id: payment.id,
      method: payment.method,
      amount: payment.amount.toSnapshot(),
      externalReference: payment.externalReference,
      recordedAt: payment.recordedAt.toISOString(),
      recordedByLabel: payment.recordedByLabel,
    })),
    returnableItems: [],
    refundRequests: [],
    canViewCost: order.canViewCost,
  };
}

function productAvailability(
  snapshot: InventorySnapshot,
): ReadonlyMap<ProductView["id"], InventoryPositionQueryView> {
  return new Map(snapshot.positions.map((position) => [position.productId, position] as const));
}

function bundleCost(
  bundle: BundleView,
  products: ReadonlyMap<string, ProductView>,
): Money | null {
  let total: Money | null = null;
  for (const component of bundle.components) {
    const cost = products.get(component.productId)?.currentCost;
    if (!cost) return null;
    total = total ? total.plus(cost.times(component.requiredQuantity)) : cost.times(component.requiredQuantity);
  }
  return total;
}

function wholesaleProduct(
  product: ProductView,
  positions: ReadonlyMap<string, InventoryPositionQueryView>,
  canViewCost: boolean,
): WholesaleSellableViewModel {
  return {
    id: product.id,
    targetType: "PRODUCT",
    name: product.name,
    sku: product.sku,
    availableQuantity: (positions.get(product.id)?.availableQuantity ?? BigInt(0)).toString(),
    componentSummary: null,
    retailPrice: moneySnapshot(product.currentRetailPrice),
    technicianPrice: moneySnapshot(product.currentTechnicianPrice),
    acquisitionCost: canViewCost ? moneySnapshot(product.currentCost) : null,
  };
}

function wholesaleBundle(
  bundle: BundleView,
  products: ReadonlyMap<ProductView["id"], ProductView>,
  positions: ReadonlyMap<ProductView["id"], InventoryPositionQueryView>,
  canViewCost: boolean,
): WholesaleSellableViewModel {
  const availability = new Map([...positions].map(([productId, position]) => [productId, position.availableQuantity] as const));
  const derived = calculateBundleAvailability(bundle.components, availability);
  const availableQuantity = derived.ok ? derived.value : BigInt(0);
  const componentSummary = bundle.components
    .map((component) => `${component.requiredQuantity.toString()} × ${products.get(component.productId)?.name ?? "Unknown component"}`)
    .join(" · ");
  return {
    id: bundle.id,
    targetType: "BUNDLE",
    name: bundle.name,
    sku: bundle.sku,
    availableQuantity: availableQuantity.toString(),
    componentSummary: componentSummary || "No components defined",
    retailPrice: moneySnapshot(bundle.currentRetailPrice),
    technicianPrice: moneySnapshot(bundle.currentTechnicianPrice),
    acquisitionCost: canViewCost ? moneySnapshot(bundleCost(bundle, products)) : null,
  };
}

export function createOrdersWorkspaceViewModel(input: {
  readonly context: ExecutionContext;
  readonly actorDisplayName: string;
  readonly page: OrderListPage;
  readonly filters?: OrdersFilterViewModel;
}): OrdersWorkspaceViewModel {
  const actor = actorViewModel(
    input.context,
    input.actorDisplayName,
    hasCapability(input.context.role, Capability.MANAGE_WHOLESALE),
  );
  const filters = input.filters ?? normalizeFilterForView({});
  return {
    state: input.page.rows.length > 0 ? "READY" : "EMPTY",
    businessName: businessName(input.context),
    locationLabel: locationLabel(input.context),
    actor,
    selection: selection(input.context),
    rows: input.page.rows.map(listRow),
    filters,
    page: input.page.page,
    pageSize: input.page.pageSize,
    totalRows: input.page.totalRows,
    hasNextPage: input.page.hasNextPage,
  };
}

export function createOrderDetailViewModel(input: {
  readonly context: ExecutionContext;
  readonly actorDisplayName: string;
  readonly order: OrderDetailView;
}): OrderDetailViewModel {
  return {
    ...detailView(input.order),
    // The query service already applied the capability-safe projection. Keep
    // the actor projection separate so UI affordances never become authority.
    canViewCost: input.context.role !== "CASHIER" && input.order.canViewCost,
  };
}

export function createWholesaleWorkspaceViewModel(input: {
  readonly context: ExecutionContext;
  readonly actorDisplayName: string;
  readonly products: readonly ProductView[];
  readonly bundles: readonly BundleView[];
  readonly snapshot: InventorySnapshot;
}): WholesaleWorkspaceViewModel {
  const actor = actorViewModel(
    input.context,
    input.actorDisplayName,
    hasCapability(input.context.role, Capability.MANAGE_WHOLESALE),
  );
  const positions = productAvailability(input.snapshot);
  const productsById = new Map(input.products.map((product) => [product.id, product]));
  const items = [
    ...input.products
      .filter((product) => product.status === "ACTIVE" && product.archivedAt === null)
      .map((product) => wholesaleProduct(product, positions, actor.canViewCost)),
    ...input.bundles
      .filter((bundle) => bundle.status === "ACTIVE" && bundle.archivedAt === null)
      .map((bundle) => wholesaleBundle(bundle, productsById, positions, actor.canViewCost)),
  ].sort((left, right) => left.name.localeCompare(right.name) || left.targetType.localeCompare(right.targetType));
  return {
    state: items.length > 0 ? "READY" : "EMPTY",
    businessName: businessName(input.context),
    locationLabel: locationLabel(input.context, input.snapshot),
    actor,
    selection: selection(input.context),
    items,
  };
}

export function createOrdersErrorViewModel(message: string): OrdersWorkspaceViewModel {
  return {
    state: "ERROR",
    businessName: "Business context required",
    locationLabel: "Unknown location",
    actor: { displayName: "Signed-in user", roleLabel: "Cashier", initials: "U", canManageWholesale: false, canViewCost: false },
    rows: [],
    filters: normalizeFilterForView({}),
    page: 1,
    pageSize: 25,
    totalRows: 0,
    hasNextPage: false,
    errorMessage: message,
  };
}

export function createOrderDetailErrorViewModel(message: string): OrderDetailViewModel {
  return {
    id: "Unavailable",
    businessId: "" as OrderDetailViewModel["businessId"],
    locationId: "" as OrderDetailViewModel["locationId"],
    channel: "WHOLESALE",
    fulfillmentStatus: "CANCELLED",
    paymentTerms: "CREDIT_AR",
    paymentStatus: "UNPAID",
    totalAmount: { minorUnits: "0", currency: "PHP" as MoneySnapshot["currency"] },
    paidAmount: { minorUnits: "0", currency: "PHP" as MoneySnapshot["currency"] },
    outstandingAmount: { minorUnits: "0", currency: "PHP" as MoneySnapshot["currency"] },
    createdAt: new Date(0).toISOString(),
    fulfilledAt: null,
    itemCount: 0,
    createdByLabel: "Operator",
    items: [],
    payments: [],
    returnableItems: [],
    refundRequests: [],
    canViewCost: false,
  };
}

export function createWholesaleErrorViewModel(message: string): WholesaleWorkspaceViewModel {
  return {
    state: "ERROR",
    businessName: "Business context required",
    locationLabel: "Unknown location",
    actor: { displayName: "Signed-in user", roleLabel: "Cashier", initials: "U", canManageWholesale: false, canViewCost: false },
    items: [],
    errorMessage: message,
  };
}

export function canManageWholesale(context: ExecutionContext): boolean {
  return hasCapability(context.role, Capability.MANAGE_WHOLESALE);
}
