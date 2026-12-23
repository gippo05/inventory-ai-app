"use client";

import {
  createColumnHelper,
  createSortedRowModel,
  rowSortingFeature,
  tableFeatures,
  useTable,
  type SortingState,
} from "@tanstack/react-table";
import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import {
  Button,
  Dialog,
  Input,
  Label,
  Modal,
  ModalOverlay,
  Tab,
  TabList,
  TabPanel,
  Tabs,
  TextField,
} from "react-aria-components";
import { AppShell } from "../app-shell";
import { Icon } from "../icons";
import { ArchiveCatalogDialog, CreateBundleDialog, CreateProductDialog, EditPricingDialog } from "./catalog-mutation-dialogs";
import type {
  CatalogItemKind,
  CatalogItemListViewModel,
  CatalogMutationAction,
  CatalogWorkspaceActions,
  CatalogWorkspaceState,
  CatalogWorkspaceViewModel,
} from "./catalog-view-model";
import {
  catalogStatusDescription,
  catalogStatusLabel,
  filterCatalogItems,
  type CatalogKindFilter,
  type CatalogStatusFilter,
} from "./catalog-presentation";

const CATALOG_KIND_FILTERS = ["ALL", "PRODUCT", "BUNDLE"] as const;
const CATALOG_STATUS_FILTERS = ["ALL", "ACTIVE", "INACTIVE", "ARCHIVED"] as const;

const catalogTableFeatures = tableFeatures({
  rowSortingFeature,
  sortedRowModel: createSortedRowModel(),
});

const columnHelper = createColumnHelper<typeof catalogTableFeatures, CatalogItemListViewModel>();

const columns = columnHelper.columns([
  columnHelper.accessor("name", { header: "Item" }),
  columnHelper.accessor("kind", { header: "Type" }),
  columnHelper.accessor("sku", { header: "SKU" }),
  columnHelper.accessor("retailPriceLabel", { header: "Retail price" }),
  columnHelper.accessor("technicianPriceLabel", { header: "Technician price" }),
  columnHelper.accessor((item) => item.media.length, { id: "media", header: "Images" }),
  columnHelper.accessor("status", { header: "Status" }),
]);

function ProductThumbnail({ item, large = false }: { readonly item: CatalogItemListViewModel; readonly large?: boolean }) {
  const primary = [...item.media].toSorted((a, b) => a.position - b.position).find((media) => media.isPrimary) ?? item.media[0];
  return (
    <span className={`product-thumbnail tone-${primary?.tone.toLocaleLowerCase() ?? "slate"}${large ? " is-large" : ""}`} role="img" aria-label={primary?.alt ?? `${item.name} has no image`}>
      <Icon name={item.kind === "BUNDLE" ? "bundle" : "products"} />
    </span>
  );
}

function StatusBadge({ status }: { readonly status: CatalogItemListViewModel["status"] }) {
  return <span className={`status-badge status-${status.toLocaleLowerCase()}`}>{catalogStatusLabel(status)}</span>;
}

function KindBadge({ kind }: { readonly kind: CatalogItemKind }) {
  return <span className={`kind-badge kind-${kind.toLocaleLowerCase()}`}>{kind === "PRODUCT" ? "Product" : "Bundle"}</span>;
}

function LoadingState() {
  return (
    <section className="catalog-surface" aria-busy="true" aria-label="Loading catalog">
      <div className="catalog-toolbar skeleton-toolbar"><span /><span /><span /></div>
      <div className="skeleton-table">
        {Array.from({ length: 7 }, (_, index) => <span key={index} />)}
      </div>
      <p className="sr-only" role="status">Loading products and bundles</p>
    </section>
  );
}

function EmptyState({ createProductAction }: { readonly createProductAction?: CatalogMutationAction }) {
  return (
    <section className="catalog-surface state-surface">
      <span className="state-icon"><Icon name="products" /></span>
      <h2>No catalog items yet</h2>
      <p>Add a product first, then create bundles from products your business sells together.</p>
      {createProductAction ? <span className="empty-state-admin-action"><CreateProductDialog action={createProductAction} /></span> : null}
      <p className="mobile-management-note">Catalog creation is available from the desktop management workspace.</p>
    </section>
  );
}

function ErrorState({ message, onRetry }: { readonly message: string; readonly onRetry: () => void }) {
  return (
    <section className="catalog-surface state-surface error-state" role="alert">
      <span className="state-icon"><Icon name="activity" /></span>
      <h2>Catalog unavailable</h2>
      <p>{message}</p>
      <Button className="secondary-button" onPress={onRetry}>Try again</Button>
    </section>
  );
}

function DetailDrawer({
  item,
  canArchive,
  canManagePricing,
  archiveAction,
  updatePricingAction,
  onOpenChange,
}: {
  readonly item: CatalogItemListViewModel | null;
  readonly canArchive: boolean;
  readonly canManagePricing: boolean;
  readonly archiveAction?: CatalogMutationAction;
  readonly updatePricingAction?: CatalogMutationAction;
  readonly onOpenChange: (open: boolean) => void;
}) {
  return (
    <ModalOverlay className="drawer-overlay" isDismissable isOpen={item !== null} onOpenChange={onOpenChange}>
      <Modal className="drawer-modal">
        <Dialog aria-label={item ? `${item.name} details` : "Catalog item details"} className="detail-drawer">
          {({ close }) => item ? (
            <>
              <header className="drawer-header">
                <div className="drawer-identity">
                  <ProductThumbnail item={item} large />
                  <div>
                    <div className="drawer-kicker"><KindBadge kind={item.kind} /><StatusBadge status={item.status} /></div>
                    <h2>{item.name}</h2>
                    <p>{item.sku}</p>
                  </div>
                </div>
                <Button className="icon-button drawer-close" aria-label="Close details" onPress={close}><Icon name="x" /></Button>
              </header>

              <Tabs className="detail-tabs" defaultSelectedKey="overview">
                <TabList aria-label="Catalog item details">
                  <Tab id="overview">Overview</Tab>
                  <Tab id="inventory">Inventory</Tab>
                  <Tab id="pricing">Pricing</Tab>
                  <Tab id="marketplaces">Marketplaces</Tab>
                  <Tab id="activity">Activity</Tab>
                </TabList>
                <TabPanel id="overview" className="drawer-panel">
                  <section className="detail-section">
                    <h3>Catalog identity</h3>
                    <dl className="detail-list">
                      <div><dt>Name</dt><dd>{item.name}</dd></div>
                      <div><dt>SKU</dt><dd className="mono">{item.sku}</dd></div>
                      <div><dt>Type</dt><dd>{item.kind === "PRODUCT" ? "Product" : "Virtual bundle"}</dd></div>
                      <div><dt>Status</dt><dd>{catalogStatusDescription(item.status)}</dd></div>
                      {item.componentSummary ? <div><dt>Definition</dt><dd>{item.componentSummary}</dd></div> : null}
                    </dl>
                  </section>
                  <section className="detail-section">
                    <div className="section-heading-row"><h3>Images</h3><span>{item.media.length} of 8</span></div>
                    {item.media.length > 0 ? (
                      <ol className="image-order-list" aria-label="Product image order">
                        {[...item.media].toSorted((a, b) => a.position - b.position).map((media) => (
                          <li key={media.id}>
                            <span className={`image-order-swatch tone-${media.tone.toLocaleLowerCase()}`}><Icon name="products" /></span>
                            <span><strong>Image {media.position + 1}</strong><small>{media.alt}</small></span>
                            {media.isPrimary ? <span className="primary-label">Primary</span> : <span className="position-label">#{media.position + 1}</span>}
                          </li>
                        ))}
                      </ol>
                    ) : <p className="quiet-copy">No images have been added.</p>}
                  </section>
                </TabPanel>
                <TabPanel id="inventory" className="drawer-panel">
                  <section className="detail-section info-section">
                    <Icon name="inventory" />
                    <div><h3>Inventory is kept outside Catalog</h3><p>{item.kind === "BUNDLE" ? "Bundle availability will be calculated from component availability supplied by Inventory." : "Physical quantities and reservations are not stored on this catalog item."}</p></div>
                  </section>
                </TabPanel>
                <TabPanel id="pricing" className="drawer-panel">
                  <section className="detail-section">
                    <h3>Store pricing</h3>
                    <dl className="detail-list">
                      <div><dt>Retail price</dt><dd className="money-value">{item.retailPriceLabel}</dd></div>
                      <div><dt>Technician price</dt><dd className="money-value">{item.technicianPriceLabel}</dd></div>
                      {item.kind === "PRODUCT" ? <div><dt>Acquisition cost</dt><dd className="money-value">{item.acquisitionCostLabel}</dd></div> : null}
                    </dl>
                    <p className="quiet-copy">Marketplace prices are not authoritative in this Catalog view.</p>
                  </section>
                </TabPanel>
                <TabPanel id="marketplaces" className="drawer-panel">
                  <section className="detail-section info-section">
                    <Icon name="marketplace" />
                    <div><h3>No marketplace mapping data</h3><p>This foundation does not create or change marketplace listings, prices, stock, or orders.</p></div>
                  </section>
                </TabPanel>
                <TabPanel id="activity" className="drawer-panel">
                  <section className="detail-section">
                    <h3>Activity history</h3>
                    <p className="quiet-copy">Catalog activity history is not persisted in the Sprint 1 foundation. No event timeline is inferred from the current record.</p>
                  </section>
                </TabPanel>
              </Tabs>

              <footer className="drawer-footer">
                <span>Changes require server authorization.</span>
                {canManagePricing && updatePricingAction && item.status !== "ARCHIVED" ? (
                  <EditPricingDialog item={item} action={updatePricingAction} onSaved={() => onOpenChange(false)} />
                ) : null}
                {canArchive && archiveAction && item.status !== "ARCHIVED" ? (
                  <ArchiveCatalogDialog item={item} action={archiveAction} onArchived={() => onOpenChange(false)} />
                ) : null}
              </footer>
            </>
          ) : null}
        </Dialog>
      </Modal>
    </ModalOverlay>
  );
}

function CatalogTable({
  items,
  onSelect,
}: {
  readonly items: readonly CatalogItemListViewModel[];
  readonly onSelect: (item: CatalogItemListViewModel) => void;
}) {
  const [sorting, setSorting] = useState<SortingState>([{ id: "name", desc: false }]);
  const table = useTable({ features: catalogTableFeatures, columns, data: items, state: { sorting }, onSortingChange: setSorting });

  return (
    <div className="table-scroll-region" tabIndex={0} aria-label="Catalog table, horizontally scrollable">
      <table className="catalog-table">
        <thead>
          {table.getHeaderGroups().map((group) => (
            <tr key={group.id}>
              {group.headers.map((header) => {
                const sorted = header.column.getIsSorted();
                return (
                  <th key={header.id} scope="col" aria-sort={sorted === "asc" ? "ascending" : sorted === "desc" ? "descending" : "none"}>
                    {header.isPlaceholder ? null : header.column.getCanSort() ? (
                      <Button className="sort-button" onPress={() => header.column.toggleSorting()}>
                        <table.FlexRender header={header} /><Icon name="sort" />
                      </Button>
                    ) : <table.FlexRender header={header} />}
                  </th>
                );
              })}
            </tr>
          ))}
        </thead>
        <tbody>
          {table.getRowModel().rows.map((row) => {
            const item = row.original;
            return (
              <tr key={row.id}>
                {row.getAllCells().map((cell) => {
                  if (cell.column.id === "name") {
                    return <td key={cell.id}><Button className="item-identity row-open-button" aria-label={`Open ${item.name} details`} onPress={() => onSelect(item)}><ProductThumbnail item={item} /><span><strong>{item.name}</strong><small>{item.subtitle}</small></span></Button></td>;
                  }
                  if (cell.column.id === "kind") return <td key={cell.id}><KindBadge kind={item.kind} />{item.componentSummary ? <small className="component-summary">{item.componentSummary}</small> : null}</td>;
                  if (cell.column.id === "status") return <td key={cell.id}><StatusBadge status={item.status} /></td>;
                  if (cell.column.id === "media") return <td key={cell.id}><span className="image-count">{item.media.length}<small>{item.media.length === 1 ? " image" : " images"}</small></span></td>;
                  return <td key={cell.id} className={cell.column.id === "sku" ? "mono" : cell.column.id.endsWith("PriceLabel") ? "money-value" : undefined}><table.FlexRender cell={cell} /></td>;
                })}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function MobileCatalogList({
  items,
  onSelect,
}: {
  readonly items: readonly CatalogItemListViewModel[];
  readonly onSelect: (item: CatalogItemListViewModel) => void;
}) {
  return (
    <ul className="mobile-catalog-list" aria-label="Catalog lookup results">
      {items.map((item) => (
        <li key={item.id}>
          <Button className="mobile-catalog-item" aria-label={`Open ${item.name} details`} onPress={() => onSelect(item)}>
            <ProductThumbnail item={item} />
            <span className="mobile-item-copy"><strong>{item.name}</strong><small>{item.sku} · {item.retailPriceLabel} · Tech {item.technicianPriceLabel}</small></span>
            <span className="mobile-item-status"><KindBadge kind={item.kind} /><StatusBadge status={item.status} /></span>
            <Icon name="chevron" />
          </Button>
        </li>
      ))}
    </ul>
  );
}

export function CatalogWorkspace({
  viewModel,
  actions,
}: {
  readonly viewModel: CatalogWorkspaceViewModel;
  readonly actions?: CatalogWorkspaceActions;
}) {
  const [workspaceState, setWorkspaceState] = useState<CatalogWorkspaceState>(viewModel.state);
  const [query, setQuery] = useState("");
  const [kindFilter, setKindFilter] = useState<CatalogKindFilter>("ALL");
  const [statusFilter, setStatusFilter] = useState<CatalogStatusFilter>("ALL");
  const [selectedItem, setSelectedItem] = useState<CatalogItemListViewModel | null>(null);
  const catalogSearchRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const focusSearch = (event: KeyboardEvent) => {
      if (event.key === "/" && document.activeElement?.tagName !== "INPUT") {
        event.preventDefault();
        catalogSearchRef.current?.focus();
      }
    };
    window.addEventListener("keydown", focusSearch);
    return () => window.removeEventListener("keydown", focusSearch);
  }, []);

  useEffect(() => {
    setWorkspaceState(viewModel.state);
  }, [viewModel.state]);

  const filteredItems = useMemo(
    () => filterCatalogItems(viewModel.items, query, kindFilter, statusFilter),
    [kindFilter, query, statusFilter, viewModel.items],
  );

  const activeCount = viewModel.items.filter((item) => item.status === "ACTIVE").length;
  const bundleCount = viewModel.items.filter((item) => item.kind === "BUNDLE").length;
  const componentProducts = viewModel.items.filter((item) => item.kind === "PRODUCT" && item.status !== "ARCHIVED");

  return (
    <AppShell
      actor={viewModel.actor}
      businessName={viewModel.businessName}
      selection={viewModel.businessId && viewModel.locationId ? { businessId: viewModel.businessId, locationId: viewModel.locationId } : undefined}
      activePath="catalog"
    >
      <CatalogPageHeading viewModel={viewModel} actions={actions} componentProducts={componentProducts} />

      <CatalogSummaryPanel viewModel={viewModel} activeCount={activeCount} bundleCount={bundleCount} />

      <CatalogStateViews workspaceState={workspaceState} viewModel={viewModel} actions={actions} />
      {workspaceState === "READY" ? (
        <CatalogResultsPanel
          query={query}
          setQuery={setQuery}
          kindFilter={kindFilter}
          setKindFilter={setKindFilter}
          statusFilter={statusFilter}
          setStatusFilter={setStatusFilter}
          filteredItems={filteredItems}
          onSelect={setSelectedItem}
          searchRef={catalogSearchRef}
        />
      ) : null}

      <CatalogDetail selectedItem={selectedItem} viewModel={viewModel} actions={actions} onOpenChange={(open) => { if (!open) setSelectedItem(null); }} />
    </AppShell>
  );
}

function CatalogPageHeading({ viewModel, actions, componentProducts }: {
  readonly viewModel: CatalogWorkspaceViewModel;
  readonly actions?: CatalogWorkspaceActions;
  readonly componentProducts: readonly CatalogItemListViewModel[];
}) {
  return (
    <header className="page-heading">
      <div>
        <p className="page-eyebrow">Catalog</p>
        <h1>Products &amp; bundles</h1>
        <p>Manage sellable identity, store pricing, images, and virtual bundle definitions.</p>
      </div>
      <div className="page-actions" aria-describedby="action-authority-note">
        {viewModel.actions.canCreateBundle && actions ? <CreateBundleDialog action={actions.createBundle} products={componentProducts} /> : null}
        {viewModel.actions.canCreateProduct && actions ? <CreateProductDialog action={actions.createProduct} /> : null}
        <span id="action-authority-note" className="sr-only">Action visibility is not authorization. Server checks remain authoritative.</span>
      </div>
    </header>
  );
}

function CatalogSummaryPanel({ viewModel, activeCount, bundleCount }: {
  readonly viewModel: CatalogWorkspaceViewModel;
  readonly activeCount: number;
  readonly bundleCount: number;
}) {
  return (
    <section className="catalog-summary" aria-label="Catalog summary">
      <div><span>Catalog items</span><strong>{viewModel.items.length}</strong></div>
      <div><span>Active</span><strong>{activeCount}</strong></div>
      <div><span>Bundles</span><strong>{bundleCount}</strong></div>
      <p><span className="summary-dot" />Catalog stores definitions only. Inventory quantities remain separate.</p>
    </section>
  );
}

function CatalogStateViews({ workspaceState, viewModel, actions }: {
  readonly workspaceState: CatalogWorkspaceState;
  readonly viewModel: CatalogWorkspaceViewModel;
  readonly actions?: CatalogWorkspaceActions;
}) {
  if (workspaceState === "LOADING") return <LoadingState />;
  if (workspaceState === "EMPTY") return <EmptyState createProductAction={viewModel.actions.canCreateProduct ? actions?.createProduct : undefined} />;
  if (workspaceState === "ERROR") return <ErrorState message={viewModel.errorMessage ?? "Catalog data could not be loaded. Business state is unchanged."} onRetry={() => window.location.reload()} />;
  return null;
}

function CatalogResultsPanel({ query, setQuery, kindFilter, setKindFilter, statusFilter, setStatusFilter, filteredItems, onSelect, searchRef }: {
  readonly query: string;
  readonly setQuery: (value: string) => void;
  readonly kindFilter: CatalogKindFilter;
  readonly setKindFilter: (value: CatalogKindFilter) => void;
  readonly statusFilter: CatalogStatusFilter;
  readonly setStatusFilter: (value: CatalogStatusFilter) => void;
  readonly filteredItems: readonly CatalogItemListViewModel[];
  readonly onSelect: (item: CatalogItemListViewModel) => void;
  readonly searchRef: RefObject<HTMLInputElement | null>;
}) {
  return (
    <section className="catalog-surface" aria-labelledby="catalog-table-title">
      <h2 id="catalog-table-title" className="sr-only">Catalog items</h2>
      <div className="catalog-toolbar">
        <TextField className="catalog-search" value={query} onChange={setQuery}>
          <Label className="sr-only">Search catalog by product, bundle, or SKU</Label>
          <Icon name="search" />
          <Input ref={searchRef} placeholder="Search product, bundle, or SKU…" />
          <kbd>/</kbd>
        </TextField>
        <Tabs className="catalog-kind-tabs" selectedKey={kindFilter} onSelectionChange={(key) => { const next = CATALOG_KIND_FILTERS.find((entry) => entry === key); if (next) setKindFilter(next); }}>
          <TabList aria-label="Catalog item type">
            <Tab id="ALL">All</Tab>
            <Tab id="PRODUCT">Products</Tab>
            <Tab id="BUNDLE">Bundles</Tab>
          </TabList>
          <TabPanel id="ALL" className="sr-only">All catalog items</TabPanel><TabPanel id="PRODUCT" className="sr-only">Products only</TabPanel><TabPanel id="BUNDLE" className="sr-only">Bundles only</TabPanel>
        </Tabs>
        <label className="status-filter">
          <span>Status</span>
          <select value={statusFilter} onChange={(event) => { const next = CATALOG_STATUS_FILTERS.find((entry) => entry === event.target.value); if (next) setStatusFilter(next); }}>
            <option value="ALL">All statuses</option><option value="ACTIVE">Active</option><option value="INACTIVE">Inactive</option><option value="ARCHIVED">Archived</option>
          </select>
        </label>
        <span className="result-count" aria-live="polite">{filteredItems.length} {filteredItems.length === 1 ? "item" : "items"}</span>
      </div>
      {filteredItems.length > 0 ? <><CatalogTable items={filteredItems} onSelect={onSelect} /><MobileCatalogList items={filteredItems} onSelect={onSelect} /></> : (
        <div className="filtered-empty-state">
          <Icon name="search" />
          <h3>No matching catalog items</h3>
          <p>Clear the search or change the item and status filters.</p>
          <Button className="text-button" onPress={() => { setQuery(""); setKindFilter("ALL"); setStatusFilter("ALL"); }}>Clear filters</Button>
        </div>
      )}
    </section>
  );
}

function CatalogDetail({ selectedItem, viewModel, actions, onOpenChange }: {
  readonly selectedItem: CatalogItemListViewModel | null;
  readonly viewModel: CatalogWorkspaceViewModel;
  readonly actions?: CatalogWorkspaceActions;
  readonly onOpenChange: (open: boolean) => void;
}) {
  return (
    <DetailDrawer
      item={selectedItem}
      canArchive={viewModel.actions.canArchiveCatalogItem}
      canManagePricing={viewModel.actions.canManagePricing}
      archiveAction={selectedItem ? (selectedItem.kind === "PRODUCT" ? actions?.archiveProduct : actions?.archiveBundle) : undefined}
      updatePricingAction={selectedItem ? (selectedItem.kind === "PRODUCT" ? actions?.updateProductPricing : actions?.updateBundlePricing) : undefined}
      onOpenChange={onOpenChange}
    />
  );
}
