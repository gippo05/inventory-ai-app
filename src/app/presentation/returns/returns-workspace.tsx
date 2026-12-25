"use client";

import { useActionState, useEffect, useState, type ReactNode } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Button, Dialog, Modal, ModalOverlay } from "react-aria-components";
import { AppShell } from "../app-shell";
import {
  dateTimeLabel,
  formatOrderMoney,
  formatOrderQuantity,
  orderTargetLabel,
  parseOrderMoneyInput,
} from "../orders/orders-presentation";
import type { RefundSummary, ReturnRow, ReturnableItem, ReturnableOrder } from "../../../modules/sales";
import { V1_OPERATING_CURRENCY } from "../../../shared/primitives/money";
import type { ReturnAction, ReturnActions, ReturnMutationState, ReturnsViewModel } from "./returns-view-model";
import { wholeQuantity } from "./returns-presentation";

const initial: ReturnMutationState = { status: "IDLE" };
const money = (minorUnits: string) => formatOrderMoney({ minorUnits, currency: V1_OPERATING_CURRENCY });

function title(value: string): string {
  return value.replaceAll("_", " ").toLowerCase().replace(/^./u, (character) => character.toUpperCase());
}

function selectionQuery(model: ReturnsViewModel): string {
  return new URLSearchParams(model.selection).toString();
}

function statusClass(value: string): string {
  return value.toLowerCase().replaceAll("_", "-");
}

function StatusChip({ category, value }: { readonly category: string; readonly value: string }) {
  return <span className={`status-badge status-${statusClass(value)}`} aria-label={`${category}: ${title(value)}`}>{title(value)}</span>;
}

type ReturnWorkflowPayload =
  | { readonly orderId: string; readonly reason: string; readonly items: readonly { readonly orderItemId: string; readonly quantity: string | undefined }[] }
  | { readonly returnId: string; readonly returnItemId: string }
  | { readonly returnId: string; readonly returnItemId: string; readonly sellableQuantity: string; readonly unsellableQuantity: string; readonly inspectionNote: string; readonly confirmed: boolean }
  | { readonly orderId: string; readonly returnId: string | null; readonly returnItemId: string | null; readonly amount: string; readonly reason: string }
  | { readonly refundRequestId: string; readonly moneyReturnedConfirmed: boolean }
  | { readonly refundRequestId: string };

function WorkflowForm({
  action,
  payload,
  children,
  label,
  disabled = false,
  selection,
  onSuccess,
}: {
  readonly action: ReturnAction;
  readonly payload: ReturnWorkflowPayload;
  readonly children?: ReactNode;
  readonly label: string;
  readonly disabled?: boolean;
  readonly selection: string;
  readonly onSuccess?: () => void;
}) {
  const router = useRouter();
  const [key, setKey] = useState("");
  const [state, formAction, pending] = useActionState(action, initial);

  useEffect(() => {
    if (!key) setKey(crypto.randomUUID());
  }, [key]);

  useEffect(() => {
    if (state.status !== "SUCCESS") return;
    setKey(crypto.randomUUID());
    onSuccess?.();
    if (state.returnId) router.push(`/returns/${state.returnId}?${selection}`);
    else router.refresh();
  }, [onSuccess, router, selection, state]);

  return <form className="catalog-form returns-form" action={formAction}>
    <input type="hidden" name="payload" value={JSON.stringify({ ...payload, idempotencyKey: key })} readOnly />
    {children}
    {state.status === "IDLE" ? null : <div className={`returns-form-feedback ${state.status === "ERROR" ? "is-error" : "is-success"}`}>
      <p className="form-message" role={state.status === "ERROR" ? "alert" : "status"}>{state.message}</p>
      {state.status === "ERROR" ? <div className="returns-error-actions">
        <Button className="text-button" type="button" onPress={() => router.refresh()}>Refresh current state</Button>
        <Button className="text-button" type="button" onPress={() => setKey(crypto.randomUUID())}>Start new attempt</Button>
      </div> : null}
    </div>}
    <footer className="form-dialog-footer">
      <Button className="primary-button" type="submit" isPending={pending} isDisabled={disabled || !key || pending}>{label}</Button>
    </footer>
  </form>;
}

export function RefundFinancialSummary({ summary, compact = false }: { readonly summary: RefundSummary; readonly compact?: boolean }) {
  const amounts: readonly [string, string][] = [
    ["Order total", summary.totalAmount],
    ["Paid", summary.paidAmount],
    ["Refunded", summary.refundedAmount],
    ["Net paid", summary.netPaidAmount],
    ["Refundable", summary.refundableAmount],
    ["Outstanding", summary.outstandingAmount],
  ];

  return <section className="orders-surface returns-financial" aria-labelledby="returns-financial-title">
    <div className="orders-section-heading">
      <div><p className="section-kicker">Independent financial state</p><h2 id="returns-financial-title">Collection & refunds</h2></div>
      <div className="returns-financial-status">{compact ? <span>Refund status: {title(summary.refundStatus)}</span> : <><span>Collection: {title(summary.paymentStatus)} · Refund: {title(summary.refundStatus)}</span><StatusChip category="Payment status" value={summary.paymentStatus} /><StatusChip category="Refund status" value={summary.refundStatus} /></>}</div>
    </div>
    <dl className="returns-money-grid">
      {amounts.flatMap(([label, amount]) => amount === "" ? [] : [<div key={label}><dt>{label}</dt><dd>{money(amount)}</dd></div>])}
    </dl>
    <p className="form-help">Paid is the gross actual collection. Refunds reduce Net paid and Refundable, but never reopen the Outstanding balance or change Payment status.</p>
  </section>;
}

function ReturnableItemsTable({ items, heading = "Original Order items" }: { readonly items: readonly ReturnableItem[]; readonly heading?: string }) {
  const eligibleItems = items.filter((item) => item.remainingQuantity !== "0");
  return <section className="orders-surface returns-order-items" aria-labelledby="returns-order-items-title">
    <div className="orders-section-heading"><div><p className="section-kicker">Immutable OrderItem snapshots</p><h2 id="returns-order-items-title">{heading}</h2></div><span>{items.length} line{items.length === 1 ? "" : "s"}</span></div>
    <div className="table-scroll-region" tabIndex={0} aria-label="Original Order items, horizontally scrollable">
      <table className="order-items-table">
        <thead><tr><th scope="col">Item</th><th scope="col">Type</th><th scope="col">Sold</th><th scope="col">Returned quantity</th><th scope="col">Remaining returnable</th></tr></thead>
        <tbody>{items.map((item) => <tr key={item.id}>
          <td><strong>{item.name}</strong><small className="orders-subline">{item.sku}</small>{item.targetType === "BUNDLE" ? <small className="orders-subline">{item.historicalComponents ? `Historical evidence: ${item.historicalComponents.length} component${item.historicalComponents.length === 1 ? "" : "s"}` : "Historical component evidence unavailable"}</small> : null}</td>
          <td>{orderTargetLabel(item.targetType)}</td>
          <td className="mono">{formatOrderQuantity(item.soldQuantity)}</td>
          <td className="mono">{formatOrderQuantity(item.returnedQuantity)}</td>
          <td className={`mono${item.remainingQuantity === "0" ? " is-zero" : ""}`}>{formatOrderQuantity(item.remainingQuantity)}</td>
        </tr>)}</tbody>
      </table>
    </div>
    {items.length === 0 ? <p className="orders-empty-copy">This Order has no eligible sold items.</p> : null}
    {items.length > 0 && eligibleItems.length === 0 ? <p className="orders-empty-copy">All sold OrderItems are already fully returned. No additional Return can be recorded.</p> : null}
  </section>;
}

function CreateReturnForm({ order, model, actions }: { readonly order: ReturnableOrder; readonly model: ReturnsViewModel; readonly actions: ReturnActions }) {
  const [quantities, setQuantities] = useState<Record<string, string>>({});
  const [reason, setReason] = useState("");
  const selected = order.items.filter((item) => (wholeQuantity(quantities[item.id] ?? "0") ?? BigInt(0)) > BigInt(0));
  const valid = selected.length > 0 && order.items.every((item) => {
    const count = wholeQuantity(quantities[item.id] ?? "0");
    return count !== null && count <= BigInt(item.remainingQuantity);
  });
  const eligible = order.items.filter((item) => item.remainingQuantity !== "0");

  return <section className="orders-surface" aria-labelledby="record-return-title">
    <div className="orders-section-heading"><div><p className="section-kicker">Original fulfilled sale</p><h2 id="record-return-title">Record a Return</h2></div><span>Server revalidates quantities</span></div>
    {order.fulfillmentStatus === "FULFILLED" ? model.canRecord ? eligible.length === 0 ? <p className="orders-empty-copy">This Order is fully returned. There are no remaining returnable units.</p>
          : <WorkflowForm action={actions.create} payload={{ orderId: order.id, reason, items: selected.map((item) => ({ orderItemId: item.id, quantity: quantities[item.id] })) }} label="Record Return" disabled={!valid || !reason.trim()} selection={selectionQuery(model)}>
            <div className="table-scroll-region" tabIndex={0} aria-label="Eligible OrderItems, horizontally scrollable"><table className="order-items-table">
              <thead><tr><th scope="col">Original item</th><th scope="col">Type</th><th scope="col">Sold</th><th scope="col">Already returned</th><th scope="col">Remaining</th><th scope="col">Return units</th></tr></thead>
              <tbody>{order.items.map((item) => <tr key={item.id}>
                <td><strong>{item.name}</strong><small className="orders-subline">{item.sku}</small>{item.targetType === "BUNDLE" && !item.historicalComponents ? <small className="returns-warning-copy">Historical Bundle evidence unavailable; positive sellable restock will fail safely.</small> : null}</td>
                <td>{orderTargetLabel(item.targetType)}</td><td>{formatOrderQuantity(item.soldQuantity)}</td><td>{formatOrderQuantity(item.returnedQuantity)}</td><td>{formatOrderQuantity(item.remainingQuantity)}</td>
                <td><label className="sr-only" htmlFor={`return-quantity-${item.id}`}>Return quantity for {item.name}</label><input id={`return-quantity-${item.id}`} className="returns-quantity" aria-label={`Return quantity for ${item.name}`} inputMode="numeric" value={quantities[item.id] ?? "0"} onChange={(event) => setQuantities({ ...quantities, [item.id]: event.target.value })} disabled={item.remainingQuantity === "0"} /></td>
              </tr>)}</tbody>
            </table></div>
            <label className="form-field" htmlFor="return-reason">Return reason<textarea id="return-reason" value={reason} maxLength={1000} onChange={(event) => setReason(event.target.value)} required /></label>
            <p className="form-help">Recording a Return reserves these returnable units against the original sale. It does not refund money or increase Inventory. Bundle quantities refer to complete historical Bundle units.</p>
          </WorkflowForm>
        : <p className="orders-empty-copy">Your role cannot record or receive Returns in this Business and Location.</p>
      : <p className="orders-empty-copy">Physical Returns can only be recorded against a fulfilled Order.</p>}
  </section>;
}

function Inspection({ item, model, action }: { readonly item: ReturnRow; readonly model: ReturnsViewModel; readonly action: ReturnAction }) {
  const [open, setOpen] = useState(false);
  const [sellable, setSellable] = useState("0");
  const [unsellable, setUnsellable] = useState(item.quantity);
  const [note, setNote] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const sellableUnits = wholeQuantity(sellable);
  const unsellableUnits = wholeQuantity(unsellable);
  const quantitiesValid = sellableUnits !== null && unsellableUnits !== null && sellableUnits + unsellableUnits === BigInt(item.quantity);
  const bundleEvidenceAvailable = item.targetType !== "BUNDLE" || item.historicalComponents !== null;
  const valid = quantitiesValid && bundleEvidenceAvailable || (quantitiesValid && sellableUnits === BigInt(0));

  function componentRestockQuantity(componentQuantity: string): string {
    if (sellableUnits === null) return "?";
    try { return (BigInt(componentQuantity) * sellableUnits).toString(); } catch { return "?"; }
  }

  return <><Button className="secondary-button" onPress={() => setOpen(true)}>Inspect {item.name}</Button>
    <ModalOverlay className="form-dialog-overlay" isDismissable isOpen={open} onOpenChange={setOpen}><Modal className="form-dialog-modal"><Dialog className="form-dialog" aria-label={`Inspect ${item.name}`}>
      {({ close }) => <><header className="form-dialog-header"><div><p className="page-eyebrow">Owner / Manager inspection</p><h2>Inspect {item.name}</h2><p>{formatOrderQuantity(item.quantity)} received {item.targetType === "BUNDLE" ? "whole Bundle units" : "Product units"}</p></div><Button className="icon-button" type="button" aria-label={`Close inspection for ${item.name}`} onPress={close}>×</Button></header>
        <WorkflowForm action={action} selection={selectionQuery(model)} label="Confirm inspection" disabled={!valid || !confirmed} onSuccess={() => setOpen(false)} payload={{ returnId: item.id, returnItemId: item.returnItemId, sellableQuantity: sellable, unsellableQuantity: unsellable, inspectionNote: note, confirmed }}>
          <div className="order-payment-form-grid"><label className="form-field" htmlFor={`sellable-${item.returnItemId}`}>{item.targetType === "BUNDLE" ? "Sellable Bundle units" : "Sellable Product units"}<input id={`sellable-${item.returnItemId}`} aria-label="Sellable quantity" inputMode="numeric" value={sellable} onChange={(event) => { setSellable(event.target.value); setConfirmed(false); }} /></label><label className="form-field" htmlFor={`unsellable-${item.returnItemId}`}>{item.targetType === "BUNDLE" ? "Unsellable Bundle units" : "Unsellable Product units"}<input id={`unsellable-${item.returnItemId}`} aria-label="Unsellable quantity" inputMode="numeric" value={unsellable} onChange={(event) => { setUnsellable(event.target.value); setConfirmed(false); }} /></label></div>
          <label className="form-field" htmlFor={`inspection-note-${item.returnItemId}`}>Condition / internal note <span className="field-optional">optional</span><textarea id={`inspection-note-${item.returnItemId}`} value={note} maxLength={1000} onChange={(event) => setNote(event.target.value)} /></label>
          <div className="returns-impact" aria-live="polite"><strong>Inventory impact preview</strong>
            {item.targetType === "BUNDLE" ? <><p>Disposition applies to complete Bundle units. There are no per-component disposition controls.</p>{item.historicalComponents ? <><p>Historical source: {item.historicalBundleSource === "LEGACY_SALE_MOVEMENTS" ? "unambiguous original sale movements" : "original OrderItem snapshot"}. The current Catalog composition is not used.</p><ul>{item.historicalComponents.map((component) => <li key={component.productId}>{formatOrderQuantity(component.requiredQuantity)} Product units per historical Bundle × {formatOrderQuantity(sellable)} sellable Bundle units = {formatOrderQuantity(componentRestockQuantity(component.requiredQuantity))} Product units restocked.</li>)}</ul><p>Reserved remains unchanged; Available increases only by the sellable Product quantities after commit.</p></> : <p role="status">Historical component evidence is unavailable. A fully unsellable decision remains available; any positive sellable quantity will be refused safely and requires manual inventory reconciliation outside this flow.</p>}</>
              : <><p>Sellable: On Hand +{formatOrderQuantity(sellable)}, Available increases by the same quantity subject to current reservations. Reserved is unchanged.</p><p>Unsellable: audit only; no On Hand or Available increase.</p></>}
            <p>Received quantity: {formatOrderQuantity(item.quantity)}. Sellable + unsellable must equal the full received quantity.</p>
          </div>
          {quantitiesValid ? null : <p className="form-message is-error" role="alert">Sellable and unsellable quantities must add up to all {formatOrderQuantity(item.quantity)} received units.</p>}
          {quantitiesValid && !bundleEvidenceAvailable && sellableUnits !== BigInt(0) ? <p className="form-message is-error" role="alert">Positive sellable restock is unavailable because the historical Bundle components cannot be established. Set sellable to 0 to complete a fully unsellable inspection.</p> : null}
          <label className="returns-confirm"><input type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} />I confirm this final disposition and its audited inventory effect.</label>
        </WorkflowForm>
      </>}
    </Dialog></Modal></ModalOverlay></>;
}

function ReturnItemFacts({ item }: { readonly item: ReturnRow }) {
  return <div className="returns-item-facts">
    <dl>
      <div><dt>Physical state</dt><dd><StatusChip category="Physical state" value={item.state} /></dd></div>
      <div><dt>Quantity</dt><dd>{formatOrderQuantity(item.quantity)} {item.targetType === "BUNDLE" ? "Bundle unit(s)" : "Product unit(s)"}</dd></div>
      <div><dt>Refund state</dt><dd><StatusChip category="Refund state" value={item.refundStatus} /></dd></div>
      {item.receivedAt ? <div><dt>Received</dt><dd>{dateTimeLabel(item.receivedAt)}{item.receivedByLabel ? ` · ${item.receivedByLabel}` : ""}</dd></div> : null}
      {item.inspectedAt ? <div><dt>Inspected</dt><dd>{dateTimeLabel(item.inspectedAt)}{item.inspectedByLabel ? ` · ${item.inspectedByLabel}` : ""}</dd></div> : null}
      {item.state === "INSPECTED" ? <><div><dt>Sellable</dt><dd>{formatOrderQuantity(item.sellableQuantity ?? "0")}</dd></div><div><dt>Unsellable</dt><dd>{formatOrderQuantity(item.unsellableQuantity ?? "0")}</dd></div></> : null}
    </dl>
    {item.state === "INSPECTED" ? <p className="returns-disposition-summary">{formatOrderQuantity(item.sellableQuantity ?? "0")} sellable · {formatOrderQuantity(item.unsellableQuantity ?? "0")} unsellable</p> : null}
    {item.inspectionNote ? <p className="returns-note"><strong>Inspection note:</strong> {item.inspectionNote}</p> : null}
  </div>;
}

function HistoricalBundleContext({ item }: { readonly item: ReturnRow }) {
  if (item.targetType !== "BUNDLE") return null;
  return <div className={`returns-history-context${item.historicalComponents ? "" : " is-warning"}`}>
    <strong>Historical Bundle context</strong>
    {item.historicalComponents ? <p>{item.historicalBundleSource === "LEGACY_SALE_MOVEMENTS" ? "Reconstructed from unambiguous original sale movements." : "Captured from the immutable original OrderItem snapshot."} Automatic restock uses these historical component quantities, not the current Catalog.</p>
      : <p>Historical component evidence is unavailable. Fully unsellable inspection remains possible; positive sellable restock fails safely and requires manual reconciliation.</p>}
  </div>;
}

function Refunds({ order, model, actions }: { readonly order: ReturnableOrder; readonly model: ReturnsViewModel; readonly actions: ReturnActions }) {
  const refundable = BigInt(order.refundableAmount) > BigInt(0);

  return <section className="orders-surface" aria-labelledby="refund-requests-title"><div className="orders-section-heading"><div><p className="section-kicker">Financial workflow</p><h2 id="refund-requests-title">Refund requests</h2></div><span>{money(order.refundableAmount)} refundable</span></div>
    {model.canRequestRefund && refundable ? <RefundRequestForm order={order} model={model} actions={actions} /> : <p className="orders-empty-copy">{refundable ? "Your role cannot request a Refund in this Business and Location." : "No additional collected money is currently refundable."}</p>}
    <RefundRequestList order={order} model={model} actions={actions} />
  </section>;
}

function RefundRequestForm({ order, model, actions }: { readonly order: ReturnableOrder; readonly model: ReturnsViewModel; readonly actions: ReturnActions }) {
  const [amount, setAmount] = useState("");
  const [reason, setReason] = useState("");
  const [returnItemId, setReturnItemId] = useState("");
  const parsed = parseOrderMoneyInput(amount);
  const valid = parsed.ok && BigInt(parsed.snapshot.minorUnits) > BigInt(0) && BigInt(parsed.snapshot.minorUnits) <= BigInt(order.refundableAmount);
  const linkedReturnId = model.detail?.id ?? null;

  return <WorkflowForm action={actions.requestRefund} selection={selectionQuery(model)} label="Request refund" disabled={!valid || !reason.trim()} payload={{ orderId: order.id, returnId: linkedReturnId, returnItemId: returnItemId || null, amount: parsed.ok ? parsed.snapshot.minorUnits : "0", reason }}>
    <div className="order-payment-form-grid"><label className="form-field" htmlFor="refund-amount">Refund amount (PHP)<input id="refund-amount" inputMode="decimal" value={amount} onChange={(event) => setAmount(event.target.value)} required /></label><label className="form-field" htmlFor="refund-reason">Refund reason<input id="refund-reason" value={reason} maxLength={1000} onChange={(event) => setReason(event.target.value)} required /></label>{model.detail ? <label className="form-field" htmlFor="refund-return-item">Link to returned item <span className="field-optional">optional</span><select id="refund-return-item" value={returnItemId} onChange={(event) => setReturnItemId(event.target.value)}><option value="">Return record only</option>{model.detail.items.map((item) => <option key={item.returnItemId} value={item.returnItemId}>{item.name} · {formatOrderQuantity(item.quantity)} units</option>)}</select></label> : null}</div>
    <p className="form-help">Request ≠ Refund completed. A pending request has no financial effect. An Owner or Manager must confirm that money was actually returned. Returns, refunds, and restock proceed independently.</p>
  </WorkflowForm>;
}

function RefundRequestList({ order, model, actions }: { readonly order: ReturnableOrder; readonly model: ReturnsViewModel; readonly actions: ReturnActions }) {
  return order.refundRequests.length === 0 ? <p className="orders-empty-copy">No refund requests are linked to this Order.</p> : <ol className="order-payment-history">{order.refundRequests.map((request) => <li className="returns-refund-request" key={request.id}><div><div className="returns-request-heading"><strong>{money(request.amount)} · <StatusChip category="Refund request" value={request.status} /></strong>{request.returnId ? <Link href={`/returns/${request.returnId}?${selectionQuery(model)}`}>Related Return</Link> : <span>Order-linked request</span>}</div><p>{request.reason}</p><small>Requested {dateTimeLabel(request.requestedAt)} by {request.requestedBy}</small>{request.decidedAt ? <small>Decided {dateTimeLabel(request.decidedAt)} by {request.decidedBy ?? "Operator"}</small> : null}{request.returnItemId ? <small>Linked to a returned item</small> : null}{request.status === "PENDING" && model.canApproveRefund ? <RefundDecision requestId={request.id} amount={request.amount} model={model} actions={actions} /> : null}</div></li>)}</ol>;
}

function RefundDecision({ requestId, amount, model, actions }: { readonly requestId: string; readonly amount: string; readonly model: ReturnsViewModel; readonly actions: ReturnActions }) {
  const [confirmed, setConfirmed] = useState(false);
  return <div className="returns-decision"><WorkflowForm action={actions.approveRefund} selection={selectionQuery(model)} label="Approve completed refund" disabled={!confirmed} payload={{ refundRequestId: requestId, moneyReturnedConfirmed: confirmed }}><label className="returns-confirm"><input type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} />I confirm {money(amount)} has actually been returned to the customer. Approval records the completed refund.</label><p className="form-help">Your authenticated identity is recorded as approver. This action does not send money through a payment provider.</p></WorkflowForm><WorkflowForm action={actions.rejectRefund} selection={selectionQuery(model)} label="Reject refund request" payload={{ refundRequestId: requestId }} /></div>;
}

function ReturnDetail({ model, actions }: { readonly model: ReturnsViewModel; readonly actions: ReturnActions }) {
  const detail = model.detail;
  if (!detail) return null;
  const order = detail.order;
  return <>
    <section className="orders-surface returns-detail-summary" aria-labelledby="return-record-title"><div className="orders-section-heading"><div><p className="section-kicker">Physical Return record</p><h2 id="return-record-title">Return record</h2></div><span>{detail.items.length} item{detail.items.length === 1 ? "" : "s"}</span></div><dl className="returns-record-meta"><div><dt>Reason</dt><dd>{detail.reason}</dd></div><div><dt>Recorded by</dt><dd>{detail.recordedByLabel || detail.requestedBy}</dd></div><div><dt>Recorded at</dt><dd>{dateTimeLabel(detail.recordedAt)}</dd></div><div><dt>Original Order</dt><dd><Link href={`/orders/${order.id}?${selectionQuery(model)}`}>{order.id.slice(0, 8)}</Link></dd></div></dl></section>
    <RefundFinancialSummary summary={order} />
    <ReturnableItemsTable items={order.items} />
    <section className="orders-surface" aria-labelledby="physical-return-items-title"><div className="orders-section-heading"><div><p className="section-kicker">Fixed receipt, human inspection</p><h2 id="physical-return-items-title">Returned item state</h2></div><span>Physical state is independent from Refund state</span></div>{detail.items.map((item) => <article className="returns-item" key={item.returnItemId}><div className="returns-item-copy"><div className="returns-item-heading"><div><h3>{item.name}</h3><p>{item.sku} · {orderTargetLabel(item.targetType)}</p></div><StatusChip category="Physical state" value={item.state} /></div><ReturnItemFacts item={item} /><HistoricalBundleContext item={item} /></div><div className="returns-item-action">{item.state === "RECORDED" && model.canRecord ? <WorkflowForm action={actions.receive} payload={{ returnId: item.id, returnItemId: item.returnItemId }} label={`Receive all ${formatOrderQuantity(item.quantity)} units`} selection={selectionQuery(model)}><p className="form-help">Receipt is whole recorded quantity only. It does not increase sellable Inventory or create an automatic Refund.</p></WorkflowForm> : null}{item.state === "RECORDED" && !model.canRecord ? <p className="form-help">Your role cannot receive this Return.</p> : null}{item.state === "RECEIVED" && model.canInspect ? <Inspection item={item} model={model} action={actions.inspect} /> : null}{item.state === "RECEIVED" && !model.canInspect ? <p className="form-help">Awaiting Owner or Manager inspection. Cashiers cannot decide stock disposition.</p> : null}{item.state === "INSPECTED" ? <p className="form-help">Inspection is complete. This ReturnItem cannot be inspected again.</p> : null}</div></article>)}</section>
    <Refunds order={order} model={model} actions={actions} />
  </>;
}

export function ReturnsWorkspace({ model, actions, state = "ALL", search = "" }: { readonly model: ReturnsViewModel; readonly actions: ReturnActions; readonly state?: string; readonly search?: string }) {
  const query = selectionQuery(model);
  const order = model.detail?.order ?? model.order;
  return <AppShell actor={model.actor} businessName={`Business · ${model.selection.businessId.slice(0, 8)}`} selection={model.selection} activePath="returns">
    <header className="page-heading"><div>{order ? <Link className="back-link" href={`/returns?${query}`}>Back to Returns</Link> : null}<p className="page-eyebrow">Commerce · Returns & inspection</p><h1>{model.detail ? "Return detail" : "Returns"}</h1><p>Track physical receipt, inspect returned stock, and manage refund requests.</p></div>{order ? <Link className="secondary-button" href={`/orders/${order.id}?${query}`}>View original Order</Link> : <Link className="secondary-button" href={`/orders?${query}&fulfillmentStatus=FULFILLED`}>Find fulfilled Order</Link>}</header>
    {order ? model.detail ? <ReturnDetail model={model} actions={actions} /> : <><RefundFinancialSummary summary={order} /><ReturnableItemsTable items={order.items} heading="Eligible original Order items" /><CreateReturnForm order={order} model={model} actions={actions} /><Refunds order={order} model={model} actions={actions} /></> : <ReturnsLookupWorkspace model={model} state={state} search={search} query={query} />}
  </AppShell>;
}

function ReturnsLookupWorkspace({ model, state, search, query }: { readonly model: ReturnsViewModel; readonly state: string; readonly search: string; readonly query: string }) {
  const [lookup, setLookup] = useState("");
  return <><form className="orders-surface returns-lookup" action="/returns"><input type="hidden" name="businessId" value={model.selection.businessId} /><input type="hidden" name="locationId" value={model.selection.locationId} /><label className="form-field" htmlFor="return-order-lookup">Original Order reference<input id="return-order-lookup" name="orderId" value={lookup} onChange={(event) => setLookup(event.target.value)} placeholder="Enter original Order ID" required /></label><Button className="primary-button" type="submit">Open Order for Return</Button></form>
      <nav className="returns-tabs" aria-label="Return lifecycle">{[["ALL", "All"], ["RECORDED", "Awaiting Return"], ["RECEIVED", "Awaiting Inspection"], ["INSPECTED", "Completed"]].map(([value, label]) => <Link key={value} className={`secondary-button${state === value ? " is-active" : ""}`} aria-current={state === value ? "page" : undefined} href={`/returns?${query}&state=${value}`}>{label}</Link>)}<span className="quiet-copy" title="Provider transit tracking is outside this local Return workflow">In Transit · unavailable</span></nav>
      <form className="returns-search" action="/returns"><input type="hidden" name="businessId" value={model.selection.businessId} /><input type="hidden" name="locationId" value={model.selection.locationId} /><input type="hidden" name="state" value={state} /><label className="form-field" htmlFor="returns-search-input">Search Order, item, or SKU<input id="returns-search-input" name="search" defaultValue={search} maxLength={100} /></label><Button className="secondary-button" type="submit">Filter Returns</Button></form>
      <section className="orders-surface" aria-labelledby="returns-list-title"><div className="orders-section-heading"><div><p className="section-kicker">Business + Location scoped</p><h2 id="returns-list-title">Return records</h2></div><span>Page {model.list?.page ?? 1}</span></div><div className="table-scroll-region" tabIndex={0} aria-label="Return records, horizontally scrollable"><table className="order-items-table returns-table"><thead><tr><th scope="col">Original Order</th><th scope="col">Returned item</th><th scope="col">Physical state</th><th scope="col">Refund state</th><th scope="col">Received</th><th scope="col">Action</th></tr></thead><tbody>{model.list?.rows.map((row) => <tr key={row.returnItemId}><td><Link href={`/orders/${row.orderId}?${query}`}>{row.orderId.slice(0, 8)}</Link><small className="orders-subline">{title(row.channel)}</small></td><td><strong>{row.name}</strong><small className="orders-subline">{row.sku} · {orderTargetLabel(row.targetType)} · {formatOrderQuantity(row.quantity)} units</small></td><td><StatusChip category="Physical state" value={row.state} /></td><td><StatusChip category="Refund state" value={row.refundStatus} /></td><td>{row.receivedAt ? <>{dateTimeLabel(row.receivedAt)}<small className="orders-subline">{row.receivedByLabel ?? "Operator"}</small></> : "Not received"}</td><td><Link className="orders-open-link" href={`/returns/${row.id}?${query}`} aria-label="Open Return">Open Return</Link></td></tr>)}</tbody></table></div>{model.list?.rows.length ? null : <p className="orders-empty-copy">No Returns match this Business, Location, search, and lifecycle filter.</p>}<footer className="returns-pagination">{(model.list?.page ?? 1) > 1 ? <Link className="secondary-button" href={`/returns?${query}&state=${state}&search=${encodeURIComponent(search)}&page=${model.list!.page - 1}`}>Previous</Link> : null}<span>Page {model.list?.page ?? 1}</span>{model.list?.hasNextPage ? <Link className="secondary-button" href={`/returns?${query}&state=${state}&search=${encodeURIComponent(search)}&page=${model.list.page + 1}`}>Next</Link> : null}</footer></section></>;
}

export function ReturnsUnavailable({ message }: { readonly message: string }) {
  return <AppShell actor={{ displayName: "Signed-in user", initials: "U", roleLabel: "Cashier" }} businessName="Business context required" activePath="returns"><header className="page-heading"><div><h1>Returns</h1></div></header><section className="orders-surface orders-state-surface" role="alert"><h2>Returns unavailable</h2><p>{message}</p></section></AppShell>;
}
