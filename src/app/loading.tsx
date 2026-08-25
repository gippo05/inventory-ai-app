import { CatalogWorkspace, type CatalogWorkspaceViewModel } from "./presentation/catalog";

const loadingView: CatalogWorkspaceViewModel = {
  state: "LOADING",
  businessName: "Loading Business context",
  actor: { displayName: "Signed-in user", roleLabel: "Cashier", initials: "U" },
  actions: { canCreateProduct: false, canCreateBundle: false, canArchiveCatalogItem: false, canManagePricing: false },
  items: [],
};

export default function Loading() {
  return <CatalogWorkspace viewModel={loadingView} />;
}
