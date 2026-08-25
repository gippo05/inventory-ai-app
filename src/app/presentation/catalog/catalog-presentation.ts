import type {
  CatalogActionVisibilityViewModel,
  CatalogActorViewModel,
  CatalogItemKind,
  CatalogItemListViewModel,
  CatalogItemStatus,
  CatalogWorkspaceState,
} from "./catalog-view-model";

export type CatalogKindFilter = "ALL" | CatalogItemKind;
export type CatalogStatusFilter = "ALL" | CatalogItemStatus;

export function catalogActionsForRole(
  role: CatalogActorViewModel["roleLabel"],
): CatalogActionVisibilityViewModel {
  const canManage = role === "Owner" || role === "Manager";
  return {
    canCreateProduct: canManage,
    canCreateBundle: canManage,
    canArchiveCatalogItem: canManage,
    canManagePricing: canManage,
  };
}

export function catalogStatusLabel(status: CatalogItemStatus): string {
  if (status === "ACTIVE") return "Active";
  if (status === "INACTIVE") return "Inactive";
  return "Archived";
}

export function catalogStatusDescription(status: CatalogItemStatus): string {
  if (status === "ACTIVE") return "Active and available to operational workflows";
  if (status === "INACTIVE") return "Inactive — retained and available for later reactivation";
  return "Archived — terminal and retained in history";
}

export function filterCatalogItems(
  items: readonly CatalogItemListViewModel[],
  query: string,
  kind: CatalogKindFilter,
  status: CatalogStatusFilter,
): readonly CatalogItemListViewModel[] {
  const normalized = query.trim().toLocaleLowerCase();
  return items.filter((item) => {
    if (kind !== "ALL" && item.kind !== kind) return false;
    if (status !== "ALL" && item.status !== status) return false;
    if (!normalized) return true;
    return [item.name, item.subtitle, item.sku, item.kind, item.status, item.componentSummary]
      .filter(Boolean)
      .some((value) => value?.toLocaleLowerCase().includes(normalized));
  });
}

export function catalogStateRegion(state: CatalogWorkspaceState): "TABLE" | "LOADING" | "EMPTY" | "ERROR" {
  return state === "READY" ? "TABLE" : state;
}

export function findCatalogDetail(
  items: readonly CatalogItemListViewModel[],
  itemId: string,
): CatalogItemListViewModel | null {
  return items.find((item) => item.id === itemId) ?? null;
}
