import { AppShell } from "../app-shell";
import { Icon } from "../icons";
import type { InventoryWorkspaceViewModel } from "./inventory-view-model";

function Quantity({ value, tone }: { readonly value: string; readonly tone?: "muted" | "positive" | "attention" }) {
  return <strong className={tone ? `inventory-quantity is-${tone}` : "inventory-quantity"}>{value}</strong>;
}

function MovementType({ type }: { readonly type: InventoryWorkspaceViewModel["movements"][number]["movementType"] }) {
  const labels = {
    STOCK_RECEIVED: "Received",
    ADJUSTMENT_GAIN: "Adjustment gain",
    ADJUSTMENT_LOSS: "Adjustment loss",
    DAMAGE: "Damage",
    SALE_SHIPMENT: "Shipment",
    SALE_FULFILLMENT: "Physical sale",
    RETURN_RESTOCK: "Return restock",
  } as const;
  return <span className={`inventory-event inventory-event-${type.toLocaleLowerCase()}`}>{labels[type]}</span>;
}

function Status({ status }: { readonly status: "ACTIVE" | "RELEASED" | "CONSUMED" }) {
  return <span className={`status-badge status-${status.toLocaleLowerCase()}`}>{status[0] + status.slice(1).toLocaleLowerCase()}</span>;
}

function InventoryTable({ viewModel }: { readonly viewModel: InventoryWorkspaceViewModel }) {
  return (
    <section className="inventory-surface" aria-labelledby="inventory-position-title">
      <div className="inventory-section-heading">
        <div><p className="section-kicker">Physical positions</p><h2 id="inventory-position-title">On Hand / Reserved / Available</h2></div>
        <span className="inventory-count">{viewModel.positions.length} products</span>
      </div>
      <div className="table-scroll-region" tabIndex={0} aria-label="Inventory positions, horizontally scrollable">
        <table className="inventory-table">
          <thead><tr><th scope="col">Product</th><th scope="col">SKU</th><th scope="col">On Hand</th><th scope="col">Reserved</th><th scope="col">Available</th><th scope="col">Status</th></tr></thead>
          <tbody>
            {viewModel.positions.map((item) => (
              <tr key={item.productId}>
                <td><span className="inventory-identity"><span className="inventory-icon"><Icon name="products" /></span><span><strong>{item.name}</strong><small>Product</small></span></span></td>
                <td className="mono">{item.sku}</td>
                <td><Quantity value={item.onHand} /></td>
                <td><Quantity value={item.reserved} tone={item.reserved !== "0" ? "attention" : "muted"} /></td>
                <td><strong className={`inventory-quantity is-available${item.available === "0" ? " is-zero" : ""}`}>{item.available}</strong></td>
                <td><span className={`status-badge status-${item.status.toLocaleLowerCase()}`}>{item.status[0] + item.status.slice(1).toLocaleLowerCase()}</span></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function BundleTable({ viewModel }: { readonly viewModel: InventoryWorkspaceViewModel }) {
  if (viewModel.bundles.length === 0) return null;
  return (
    <section className="inventory-surface" aria-labelledby="inventory-bundle-title">
      <div className="inventory-section-heading"><div><p className="section-kicker">Derived availability</p><h2 id="inventory-bundle-title">Bundles</h2></div><span className="inventory-count">Component-constrained</span></div>
      <div className="table-scroll-region" tabIndex={0} aria-label="Bundle availability, horizontally scrollable">
        <table className="inventory-table">
          <thead><tr><th scope="col">Bundle</th><th scope="col">SKU</th><th scope="col">Available</th><th scope="col">Constraint</th><th scope="col">Status</th></tr></thead>
          <tbody>{viewModel.bundles.map((bundle) => <tr key={bundle.bundleId}>
            <td><span className="inventory-identity"><span className="inventory-icon is-bundle"><Icon name="bundle" /></span><span><strong>{bundle.name}</strong><small>Virtual bundle</small></span></span></td>
            <td className="mono">{bundle.sku}</td><td><Quantity value={bundle.available} tone={bundle.available === "0" ? "attention" : "positive"} /></td>
            <td className="quiet-copy">{bundle.constraint}</td><td><span className={`status-badge status-${bundle.status.toLocaleLowerCase()}`}>{bundle.status[0] + bundle.status.slice(1).toLocaleLowerCase()}</span></td>
          </tr>)}</tbody>
        </table>
      </div>
      <p className="inventory-note"><Icon name="activity" /> Bundles do not own physical stock. Availability is calculated from component Available quantities.</p>
    </section>
  );
}

function HistoryColumns({ viewModel }: { readonly viewModel: InventoryWorkspaceViewModel }) {
  return (
    <div className="inventory-history-grid">
      <section className="inventory-surface" aria-labelledby="movement-history-title">
        <div className="inventory-section-heading"><div><p className="section-kicker">Immutable physical history</p><h2 id="movement-history-title">Recent movements</h2></div><span className="inventory-count">{viewModel.movements.length}</span></div>
        {viewModel.movements.length === 0 ? <p className="inventory-empty-copy">No physical movements have been recorded at this location.</p> : <ol className="inventory-history-list">{viewModel.movements.map((movement) => <li key={movement.id}>
          <div className="history-marker"><Icon name="activity" /></div><div className="history-copy"><div><strong>{movement.productName}</strong><MovementType type={movement.movementType} /></div><small>{movement.occurredAt}</small><span>On Hand {movement.onHandAfter} · Reserved {movement.reservedAfter} · Available {movement.availableAfter}</span></div><Quantity value={movement.quantityDelta} tone={movement.quantityDelta.startsWith("+") ? "positive" : movement.movementType === "SALE_SHIPMENT" || movement.movementType === "DAMAGE" || movement.movementType === "ADJUSTMENT_LOSS" ? "attention" : "muted"} />
        </li>)}</ol>}
      </section>
      <section className="inventory-surface" aria-labelledby="reservation-history-title">
        <div className="inventory-section-heading"><div><p className="section-kicker">Commitment history</p><h2 id="reservation-history-title">Recent reservations</h2></div><span className="inventory-count">{viewModel.reservations.length}</span></div>
        {viewModel.reservations.length === 0 ? <p className="inventory-empty-copy">No reservations have been recorded at this location.</p> : <ol className="inventory-history-list">{viewModel.reservations.map((reservation) => <li key={reservation.id}>
          <div className="history-marker is-reservation"><Icon name="orders" /></div><div className="history-copy"><div><strong>{reservation.productName}</strong><Status status={reservation.status} /></div><small>{reservation.createdAt}</small><span className="mono">{reservation.source}</span></div><Quantity value={reservation.quantity} tone={reservation.status === "ACTIVE" ? "attention" : "muted"} />
        </li>)}</ol>}
      </section>
    </div>
  );
}

export function InventoryWorkspace({ viewModel }: { readonly viewModel: InventoryWorkspaceViewModel }) {
  const canViewAuditHistory = viewModel.actor.roleLabel !== "Cashier";
  return <AppShell actor={viewModel.actor} businessName={viewModel.businessName} selection={viewModel.selection} activePath="inventory">
    <header className="page-heading inventory-page-heading"><div><p className="page-eyebrow">Inventory · {viewModel.locationLabel}</p><h1>Stock truth &amp; commitments</h1><p>Read physical quantities, component-derived bundle availability, and the immutable history behind them.</p></div></header>
    {viewModel.state === "ERROR" ? <section className="inventory-surface state-surface error-state" role="alert"><span className="state-icon"><Icon name="activity" /></span><h2>Inventory unavailable</h2><p>{viewModel.errorMessage}</p></section> : null}
    {viewModel.state === "EMPTY" ? <section className="inventory-surface state-surface"><span className="state-icon"><Icon name="inventory" /></span><h2>No catalog items yet</h2><p>Create a product before inventory positions can be observed. Inventory quantities remain outside Catalog.</p></section> : null}
    {viewModel.state === "READY" ? <><div className={`inventory-summary${canViewAuditHistory ? "" : " is-read-only"}`} aria-label="Inventory summary"><div><span>Products</span><strong>{viewModel.positions.length}</strong></div>{canViewAuditHistory ? <><div><span>Physical movements</span><strong>{viewModel.movements.length}</strong></div><div><span>Reservations</span><strong>{viewModel.reservations.filter((reservation) => reservation.status === "ACTIVE").length}</strong></div></> : null}<p><span className="summary-dot" />Available is always On Hand minus Reserved.</p></div><InventoryTable viewModel={viewModel} /><BundleTable viewModel={viewModel} />{canViewAuditHistory ? <HistoryColumns viewModel={viewModel} /> : null}</> : null}
  </AppShell>;
}
