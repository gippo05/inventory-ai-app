import Link from "next/link";
import { AppShell } from "../app-shell";
import { Icon } from "../icons";
import {
  dateTimeLabel,
  formatOrderMoney,
  formatOrderQuantity,
  orderChannelLabel,
  orderFulfillmentLabel,
  orderPaymentStatusLabel,
  orderPaymentTermsLabel,
  orderStatusClass,
  statusBadgeAccessibility,
} from "./orders-presentation";
import type { OrdersFilterViewModel, OrdersWorkspaceViewModel } from "./orders-view-model";

function orderHref(
  viewModel: OrdersWorkspaceViewModel,
  changes: Partial<OrdersFilterViewModel> & { readonly page?: number } = {},
): string {
  if (!viewModel.selection) return "/orders";
  const filters = { ...viewModel.filters, ...changes };
  const params = new URLSearchParams({
    businessId: viewModel.selection.businessId,
    locationId: viewModel.selection.locationId,
  });
  if (filters.search) params.set("search", filters.search);
  if (filters.channel !== "ALL") params.set("channel", filters.channel);
  if (filters.fulfillmentStatus !== "ALL") params.set("fulfillmentStatus", filters.fulfillmentStatus);
  if (filters.paymentStatus !== "ALL") params.set("paymentStatus", filters.paymentStatus);
  if (filters.paymentTerms !== "ALL") params.set("paymentTerms", filters.paymentTerms);
  if (filters.fromDate) params.set("fromDate", filters.fromDate);
  if (filters.toDate) params.set("toDate", filters.toDate);
  if (changes.page && changes.page > 1) params.set("page", changes.page.toString());
  return `/orders?${params.toString()}`;
}

function detailHref(viewModel: OrdersWorkspaceViewModel, orderId: string): string {
  if (!viewModel.selection) return `/orders/${encodeURIComponent(orderId)}`;
  return `/orders/${encodeURIComponent(orderId)}?businessId=${encodeURIComponent(viewModel.selection.businessId)}&locationId=${encodeURIComponent(viewModel.selection.locationId)}`;
}

function StatusBadge({ label, value }: { readonly label: string; readonly value: string }) {
  const accessible = statusBadgeAccessibility(label, value);
  return <span className={`status-badge status-${orderStatusClass(value)}`} aria-label={accessible.ariaLabel}>
    {accessible.visibleText}
  </span>;
}

function OrdersFilters({ viewModel }: { readonly viewModel: OrdersWorkspaceViewModel }) {
  const filters = viewModel.filters;
  return (
    <form className="orders-filter-form" method="get" aria-label="Filter Orders">
      <input type="hidden" name="businessId" value={viewModel.selection?.businessId ?? ""} />
      <input type="hidden" name="locationId" value={viewModel.selection?.locationId ?? ""} />
      <div className="orders-search-field">
        <Icon name="search" />
        <label className="sr-only" htmlFor="orders-search">Search by Order ID</label>
        <input id="orders-search" name="search" defaultValue={filters.search} placeholder="Search by Order ID" />
      </div>
      <label className="orders-filter-field"><span>Channel</span><select name="channel" defaultValue={filters.channel}>
        <option value="ALL">All channels</option>
        <option value="PHYSICAL_STORE">Physical Store</option>
        <option value="WHOLESALE">Wholesale</option>
        <option value="SHOPEE">Shopee</option>
        <option value="LAZADA">Lazada</option>
        <option value="TIKTOK_SHOP">TikTok Shop</option>
      </select></label>
      <label className="orders-filter-field"><span>Fulfillment</span><select name="fulfillmentStatus" defaultValue={filters.fulfillmentStatus}>
        <option value="ALL">All states</option>
        <option value="RESERVED">Reserved</option>
        <option value="FULFILLED">Fulfilled</option>
        <option value="CANCELLED">Cancelled</option>
      </select></label>
      <label className="orders-filter-field"><span>Payment</span><select name="paymentStatus" defaultValue={filters.paymentStatus}>
        <option value="ALL">All payment states</option>
        <option value="UNPAID">Unpaid</option>
        <option value="PARTIALLY_PAID">Partially paid</option>
        <option value="PAID">Paid</option>
      </select></label>
      <label className="orders-filter-field"><span>Terms</span><select name="paymentTerms" defaultValue={filters.paymentTerms}>
        <option value="ALL">All terms</option>
        <option value="PAY_NOW">Pay now</option>
        <option value="COD">COD</option>
        <option value="CREDIT_AR">Credit AR</option>
      </select></label>
      <label className="orders-filter-field orders-date-field"><span>From</span><input type="date" name="fromDate" defaultValue={filters.fromDate} /></label>
      <label className="orders-filter-field orders-date-field"><span>To</span><input type="date" name="toDate" defaultValue={filters.toDate} /></label>
      <button className="secondary-button" type="submit">Apply filters</button>
      <Link className="text-button" href={orderHref(viewModel, { search: "", channel: "ALL", fulfillmentStatus: "ALL", paymentStatus: "ALL", paymentTerms: "ALL", fromDate: "", toDate: "", page: 1 })}>Clear</Link>
    </form>
  );
}

function OrdersTable({ viewModel }: { readonly viewModel: OrdersWorkspaceViewModel }) {
  return (
    <div className="table-scroll-region" tabIndex={0} aria-label="Orders, horizontally scrollable">
      <table className="orders-table">
        <thead>
          <tr><th scope="col">Order</th><th scope="col">Channel</th><th scope="col">Fulfillment</th><th scope="col">Payment</th><th scope="col">Total</th><th scope="col">Outstanding</th><th scope="col">Created</th><th scope="col"><span className="sr-only">Open</span></th></tr>
        </thead>
        <tbody>
          {viewModel.rows.map((row) => (
            <tr key={row.id}>
              <td><Link className="orders-id-link" href={detailHref(viewModel, row.id)}>
                <span className="orders-id-mark"><Icon name="orders" /></span><span><strong className="mono">{row.id}</strong><small>{formatOrderQuantity(row.itemCount.toString())} line{row.itemCount === 1 ? "" : "s"}</small></span>
              </Link></td>
              <td><span className={`orders-channel orders-channel-${orderStatusClass(row.channel)}`}>{orderChannelLabel(row.channel)}</span><small className="orders-subline">{orderPaymentTermsLabel(row.paymentTerms)}</small></td>
              <td><StatusBadge label="Fulfillment" value={orderFulfillmentLabel(row.fulfillmentStatus)} /></td>
              <td><div className="orders-payment-cell"><StatusBadge label="Payment" value={orderPaymentStatusLabel(row.paymentStatus)} /><small>{formatOrderMoney(row.paidAmount)} paid</small></div></td>
              <td className="money-value">{formatOrderMoney(row.totalAmount)}</td>
              <td className={`money-value${row.outstandingAmount.minorUnits !== "0" ? " is-outstanding" : ""}`}>{formatOrderMoney(row.outstandingAmount)}</td>
              <td><span className="orders-date">{dateTimeLabel(row.createdAt)}</span><small className="orders-subline">{row.createdByLabel}</small></td>
              <td><Link className="orders-open-link" href={detailHref(viewModel, row.id)} aria-label={`Open Order ${row.id} details`}><Icon name="chevron" /></Link></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Pagination({ viewModel }: { readonly viewModel: OrdersWorkspaceViewModel }) {
  const firstRow = viewModel.totalRows === 0 ? 0 : (viewModel.page - 1) * viewModel.pageSize + 1;
  const lastRow = Math.min(viewModel.page * viewModel.pageSize, viewModel.totalRows);
  return (
    <div className="orders-pagination" aria-label="Orders pagination">
      <span>Showing {firstRow}–{lastRow} of {viewModel.totalRows}</span>
      <div><Link className={`secondary-button${viewModel.page <= 1 ? " is-disabled" : ""}`} aria-disabled={viewModel.page <= 1} href={viewModel.page <= 1 ? orderHref(viewModel) : orderHref(viewModel, { page: viewModel.page - 1 })}>Previous</Link><Link className={`secondary-button${!viewModel.hasNextPage ? " is-disabled" : ""}`} aria-disabled={!viewModel.hasNextPage} href={!viewModel.hasNextPage ? orderHref(viewModel) : orderHref(viewModel, { page: viewModel.page + 1 })}>Next</Link></div>
    </div>
  );
}

function StateSurface({ viewModel }: { readonly viewModel: OrdersWorkspaceViewModel }) {
  if (viewModel.state === "ERROR") return <section className="orders-surface orders-state-surface error-state" role="alert"><span className="state-icon"><Icon name="activity" /></span><h2>Orders unavailable</h2><p>{viewModel.errorMessage}</p></section>;
  if (viewModel.state === "EMPTY") return <section className="orders-surface orders-state-surface"><span className="state-icon"><Icon name="orders" /></span><h2>{viewModel.totalRows === 0 && viewModel.filters.search ? "No matching Orders" : "No Orders yet"}</h2><p>{viewModel.filters.search ? "Try a different Order ID or clear the filters." : "Authoritative Orders will appear here after a completed Physical Store sale or a reserved Wholesale Order."}</p>{viewModel.actor.canManageWholesale && viewModel.selection ? <Link className="primary-button" href={`/orders/new?businessId=${encodeURIComponent(viewModel.selection.businessId)}&locationId=${encodeURIComponent(viewModel.selection.locationId)}`}><Icon name="plus" />New Wholesale Order</Link> : null}</section>;
  return null;
}

export function OrdersWorkspace({ viewModel }: { readonly viewModel: OrdersWorkspaceViewModel }) {
  return <AppShell actor={viewModel.actor} businessName={viewModel.businessName} selection={viewModel.selection} activePath="orders">
    <header className="page-heading orders-page-heading"><div><p className="page-eyebrow">Commerce · {viewModel.locationLabel}</p><h1>Orders</h1><p>Read historical order snapshots, derived payment balances, and the legal Wholesale state.</p></div>{viewModel.actor.canManageWholesale && viewModel.selection ? <div className="page-actions"><Link className="primary-button" href={`/orders/new?businessId=${encodeURIComponent(viewModel.selection.businessId)}&locationId=${encodeURIComponent(viewModel.selection.locationId)}`}><Icon name="plus" />New Wholesale Order</Link></div> : null}</header>
    <div className="orders-summary" aria-label="Orders summary"><div><span>Visible Orders</span><strong>{viewModel.totalRows}</strong></div><div><span>Page</span><strong>{viewModel.page}</strong></div><p><span className="summary-dot" />Payment state is derived from immutable actual Payments.</p></div>
    <OrdersFilters viewModel={viewModel} />
    <StateSurface viewModel={viewModel} />
    {viewModel.state === "READY" ? <section className="orders-surface" aria-labelledby="orders-table-title"><div className="orders-section-heading"><div><p className="section-kicker">Server-filtered history</p><h2 id="orders-table-title">Recent Orders</h2></div><span>{viewModel.pageSize} per page</span></div><OrdersTable viewModel={viewModel} /><Pagination viewModel={viewModel} /></section> : null}
  </AppShell>;
}
