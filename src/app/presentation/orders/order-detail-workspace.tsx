"use client";

import { useActionState, useEffect, useState } from "react";
import Link from "next/link";
import { Button, Dialog, Input, Label, Modal, ModalOverlay, TextField } from "react-aria-components";
import { useRouter } from "next/navigation";
import { AppShell } from "../app-shell";
import { RefundFinancialSummary } from "../returns/returns-workspace";
import { Icon } from "../icons";
import {
  dateTimeLabel,
  formatOrderMoney,
  formatOrderQuantity,
  getOrderAttemptKey,
  isIdempotencyConflict,
  minorUnits,
  orderChannelLabel,
  orderFulfillmentLabel,
  orderPaymentMethodLabel,
  orderPaymentStatusLabel,
  orderPaymentTermsLabel,
  orderStatusClass,
  orderTargetLabel,
  parseOrderMoneyInput,
  paymentCollectionEligible,
} from "./orders-presentation";
import type {
  OrderDetailActions,
  OrderDetailViewModel,
  OrderMutationState,
  OrdersActorViewModel,
} from "./orders-view-model";

const initialMutationState: OrderMutationState = { status: "IDLE" };
const PAYMENT_METHODS = ["CASH", "GCASH", "MAYA", "BANK_TRANSFER", "CARD"] as const;

function MutationMessage({
  state,
  onStartNewAttempt,
  newAttemptLabel,
}: {
  readonly state: OrderMutationState;
  readonly onStartNewAttempt?: () => void;
  readonly newAttemptLabel?: string;
}) {
  if (state.status === "IDLE") return null;
  return <p className={`form-message ${state.status === "ERROR" ? "is-error" : "is-success"}`} role={state.status === "ERROR" ? "alert" : "status"}>{state.message}{state.status === "ERROR" && isIdempotencyConflict(state.code) && onStartNewAttempt && newAttemptLabel ? <Button className="text-button" type="button" onPress={onStartNewAttempt}>{newAttemptLabel}</Button> : null}</p>;
}

function StatusBadges({ order }: { readonly order: OrderDetailViewModel }) {
  return <div className="order-detail-badges"><span className={`status-badge status-${orderStatusClass(order.fulfillmentStatus)}`}>{orderFulfillmentLabel(order.fulfillmentStatus)}</span><span className={`status-badge status-${orderStatusClass(order.paymentStatus)}`}>{orderPaymentStatusLabel(order.paymentStatus)}</span></div>;
}

function ConfirmationDialog({
  title,
  description,
  confirmLabel,
  action,
  orderId,
  onCommitted,
}: {
  readonly title: string;
  readonly description: string;
  readonly confirmLabel: string;
  readonly action: NonNullable<OrderDetailActions["fulfillWholesale"]>;
  readonly orderId: string;
  readonly onCommitted: () => void;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [idempotencyKey, setIdempotencyKey] = useState("");
  const [state, formAction, isPending] = useActionState(action, initialMutationState);
  useEffect(() => { if (open && !idempotencyKey) setIdempotencyKey(getOrderAttemptKey(null)); }, [idempotencyKey, open]);
  useEffect(() => {
    if (state.status === "SUCCESS") {
      setOpen(false);
      setIdempotencyKey(getOrderAttemptKey(null, true));
      onCommitted();
      router.refresh();
    }
  }, [onCommitted, router, state]);
  function startNewAttempt() { setIdempotencyKey((current) => getOrderAttemptKey(current, true)); }
  const newAttemptLabel = confirmLabel === "Cancel Order" ? "Start new cancellation attempt" : "Start new fulfillment attempt";
  return <>
    <Button className={confirmLabel === "Cancel Order" ? "archive-button" : "secondary-button"} onPress={() => setOpen(true)} isDisabled={isPending}>{confirmLabel}</Button>
    <ModalOverlay className="form-dialog-overlay" isDismissable isOpen={open} onOpenChange={setOpen}>
      <Modal className="form-dialog-modal">
        <Dialog className="form-dialog" aria-label={title}>
          {({ close }) => <>
            <header className="form-dialog-header"><div><p className="page-eyebrow">Wholesale lifecycle</p><h2>{title}</h2><p>{description}</p></div><Button className="icon-button" aria-label={`Close ${title}`} onPress={close}><Icon name="x" /></Button></header>
            <form className="catalog-form" action={formAction}>
              <input type="hidden" name="payload" value={JSON.stringify({ orderId, idempotencyKey })} readOnly />
              <p className="form-help">This action is authoritative and irreversible for the selected legal state. Review the current Order detail before confirming.</p>
              <MutationMessage state={state} onStartNewAttempt={startNewAttempt} newAttemptLabel={newAttemptLabel} />
              <footer className="form-dialog-footer"><Button className="secondary-button" onPress={close}>Keep Order</Button><Button className={confirmLabel === "Cancel Order" ? "archive-button" : "primary-button"} type="submit" isPending={isPending} isDisabled={!idempotencyKey}>{confirmLabel}</Button></footer>
            </form>
          </>}
        </Dialog>
      </Modal>
    </ModalOverlay>
  </>;
}

function LifecycleActions({ order, actor, actions }: { readonly order: OrderDetailViewModel; readonly actor: OrdersActorViewModel; readonly actions?: OrderDetailActions }) {
  const router = useRouter();
  const [message, setMessage] = useState<string | null>(null);
  if (!actions || !actor.canManageWholesale) return null;
  if (order.channel !== "WHOLESALE" || order.fulfillmentStatus !== "RESERVED") return null;
  const refresh = () => { setMessage(null); router.refresh(); };
  return <div className="order-detail-actions"><span className="quiet-copy">Next legal state</span>{actions.fulfillWholesale ? <ConfirmationDialog title="Fulfill this Wholesale Order?" description="Fulfillment consumes the existing reservation and moves the Order to FULFILLED. Partial fulfillment is not supported." confirmLabel="Fulfill Order" action={actions.fulfillWholesale} orderId={order.id} onCommitted={refresh} /> : null}{actions.cancelWholesale ? <ConfirmationDialog title="Cancel this Wholesale Order?" description="Cancellation releases the existing reservation and moves the Order to CANCELLED. Any actual Payments remain recorded." confirmLabel="Cancel Order" action={actions.cancelWholesale} orderId={order.id} onCommitted={refresh} /> : null}{message ? <span>{message}</span> : null}</div>;
}

function PaymentCollection({ order, action }: { readonly order: OrderDetailViewModel; readonly action?: OrderDetailActions["recordOrderPayment"] }) {
  const router = useRouter();
  const [method, setMethod] = useState<(typeof PAYMENT_METHODS)[number]>("CASH");
  const [amount, setAmount] = useState("");
  const [reference, setReference] = useState("");
  const [idempotencyKey, setIdempotencyKey] = useState("");
  const [state, formAction, isPending] = useActionState(action ?? ((_previous: OrderMutationState) => Promise.resolve(initialMutationState)), initialMutationState);
  const eligible = paymentCollectionEligible(order);
  const parsedAmount = parseOrderMoneyInput(amount);
  const amountIsValid = parsedAmount.ok && minorUnits(parsedAmount.snapshot) > BigInt(0) && minorUnits(parsedAmount.snapshot) <= minorUnits(order.outstandingAmount);
  useEffect(() => { if (eligible && !idempotencyKey) setIdempotencyKey(getOrderAttemptKey(null)); }, [eligible, idempotencyKey]);
  useEffect(() => {
    if (state.status === "SUCCESS") {
      setAmount("");
      setReference("");
      setIdempotencyKey(getOrderAttemptKey(null, true));
      router.refresh();
    }
  }, [router, state]);
  function startNewPaymentAttempt() { setIdempotencyKey((current) => getOrderAttemptKey(current, true)); }
  if (!eligible || !action) return null;
  const payload = {
    orderId: order.id,
    idempotencyKey,
    method,
    amount: parsedAmount.ok ? parsedAmount.snapshot : { minorUnits: "0", currency: "PHP" },
    externalReference: reference.trim() || null,
  };
  return <section className="orders-surface order-payment-collection" aria-labelledby="order-payment-collection-title"><div className="orders-section-heading"><div><p className="section-kicker">Later collection</p><h2 id="order-payment-collection-title">Record actual Payment</h2></div><span>{formatOrderMoney(order.outstandingAmount)} outstanding</span></div><form className="order-payment-form" action={formAction}><input type="hidden" name="payload" value={JSON.stringify(payload)} readOnly /><div className="order-payment-form-grid"><label className="orders-filter-field"><span>Method</span><select value={method} onChange={(event) => { const next = PAYMENT_METHODS.find((entry) => entry === event.target.value); if (next) setMethod(next); }}>{PAYMENT_METHODS.map((value) => <option key={value} value={value}>{orderPaymentMethodLabel(value)}</option>)}</select></label><TextField className="form-field" name="amount" value={amount} onChange={setAmount}><Label>Applied amount</Label><Input inputMode="decimal" placeholder="0.00" /></TextField><TextField className="form-field" name="externalReference" value={reference} onChange={setReference}><Label>External reference <span className="field-optional">optional</span></Label><Input placeholder="Receipt or bank reference" /></TextField></div><p className="form-help">Only the amount actually applied is recorded. The server re-derives the outstanding balance under an Order lock; the browser preview is not authoritative.</p>{!amountIsValid && amount ? <p className="form-message is-error" role="alert">Enter a positive PHP amount no greater than the current outstanding balance.</p> : null}<MutationMessage state={state} onStartNewAttempt={startNewPaymentAttempt} newAttemptLabel="Start new payment attempt" /><footer className="order-payment-footer"><span>Terms: {orderPaymentTermsLabel(order.paymentTerms)} · Status updates after commit.</span><Button className="primary-button" type="submit" isPending={isPending} isDisabled={!amountIsValid || !idempotencyKey}>Record Payment</Button></footer></form></section>;
}

function OrderSummary({ order }: { readonly order: OrderDetailViewModel }) {
  return <div className="order-summary-grid" aria-label="Order summary"><div><span>Total</span><strong>{formatOrderMoney(order.totalAmount)}</strong></div><div><span>Paid</span><strong>{formatOrderMoney(order.paidAmount)}</strong></div><div><span>Outstanding</span><strong className={order.outstandingAmount.minorUnits === "0" ? "is-settled" : "is-outstanding"}>{formatOrderMoney(order.outstandingAmount)}</strong></div><div><span>Lines</span><strong>{formatOrderQuantity(order.itemCount.toString())}</strong></div></div>;
}

function OrderItems({ order }: { readonly order: OrderDetailViewModel }) {
  return <section className="orders-surface" aria-labelledby="order-items-title"><div className="orders-section-heading"><div><p className="section-kicker">Immutable snapshot</p><h2 id="order-items-title">Order Items</h2></div><span>{order.itemCount} line{order.itemCount === 1 ? "" : "s"}</span></div><div className="table-scroll-region" tabIndex={0} aria-label="Order items, horizontally scrollable"><table className="order-items-table"><thead><tr><th scope="col">Item</th><th scope="col">Qty</th><th scope="col">Unit price</th><th scope="col">Discount / unit</th>{order.canViewCost ? <th scope="col">Cost / unit</th> : null}<th scope="col">Line total</th></tr></thead><tbody>{order.items.map((item) => <tr key={item.id}><td><div className="order-item-identity"><span className={`orders-id-mark${item.targetType === "BUNDLE" ? " is-bundle" : ""}`}><Icon name={item.targetType === "BUNDLE" ? "bundle" : "products"} /></span><span><strong>{item.name}</strong><small className="mono">{item.sku} · {item.targetType}</small>{item.bundleComponentsSnapshot ? <small className="orders-subline">{item.bundleComponentsSnapshot.length} component snapshots retained</small> : null}</span></div></td><td className="mono">{formatOrderQuantity(item.quantity)}</td><td className="money-value"><span>{formatOrderMoney(item.finalUnitPrice)}</span>{item.selectedPriceTier ? <small className="orders-subline">{item.selectedPriceTier}</small> : <small className="orders-subline">Negotiated</small>}</td><td className="money-value">{formatOrderMoney(item.manualDiscountPerUnit)}</td>{order.canViewCost ? <td className="money-value">{formatOrderMoney(item.unitCostSnapshot)}</td> : null}<td className="money-value">{formatOrderMoney(item.lineTotal)}</td></tr>)}</tbody></table></div></section>;
}

function OrderReturnsSummary({ order }: { readonly order: OrderDetailViewModel }) {
  const returnedItems = order.returnableItems.filter((item) => item.returnedQuantity !== "0");
  return <section className="orders-surface order-returns-summary" aria-labelledby="order-returns-summary-title">
    <div className="orders-section-heading"><div><p className="section-kicker">Sprint 4 operational facts</p><h2 id="order-returns-summary-title">Returns & refunds</h2></div><Link className="secondary-button" href={`/returns?businessId=${encodeURIComponent(order.businessId)}&locationId=${encodeURIComponent(order.locationId)}&orderId=${encodeURIComponent(order.id)}`}>Open Return records</Link></div>
    {returnedItems.length === 0 ? <p className="orders-empty-copy">No returned quantity is recorded for this Order. Refund capacity remains shown in the financial summary above.</p> : <div className="table-scroll-region" tabIndex={0} aria-label="Order return quantities, horizontally scrollable"><table className="order-items-table"><thead><tr><th scope="col">Item</th><th scope="col">Type</th><th scope="col">Sold</th><th scope="col">Returned</th><th scope="col">Remaining returnable</th></tr></thead><tbody>{returnedItems.map((item) => <tr key={item.id}><td><strong>{item.name}</strong><small className="orders-subline">{item.sku}</small></td><td>{orderTargetLabel(item.targetType)}</td><td className="mono">{formatOrderQuantity(item.soldQuantity)}</td><td className="mono">{formatOrderQuantity(item.returnedQuantity)}</td><td className="mono">{formatOrderQuantity(item.remainingQuantity)}</td></tr>)}</tbody></table></div>}
    {order.refundRequests.length > 0 ? <p className="form-help order-returns-request-note">{order.refundRequests.length} Refund request{order.refundRequests.length === 1 ? "" : "s"} linked to this Order. Approval status is independent from physical Return state.</p> : null}
  </section>;
}

function PaymentHistory({ order }: { readonly order: OrderDetailViewModel }) {
  return <section className="orders-surface" aria-labelledby="order-payments-title"><div className="orders-section-heading"><div><p className="section-kicker">Immutable actual money</p><h2 id="order-payments-title">Payment History</h2></div><span>{order.payments.length} record{order.payments.length === 1 ? "" : "s"}</span></div>{order.payments.length === 0 ? <p className="orders-empty-copy">No actual Payment has been applied to this Order.</p> : <ol className="order-payment-history">{order.payments.map((payment) => <li key={payment.id}><span className="payment-history-mark"><Icon name="check" /></span><div><strong>{formatOrderMoney(payment.amount)} · {orderPaymentMethodLabel(payment.method)}</strong><span>{dateTimeLabel(payment.recordedAt)} · {payment.recordedByLabel}</span>{payment.externalReference ? <small>Reference: {payment.externalReference}</small> : null}</div><code>{payment.id}</code></li>)}</ol>}{order.fulfillmentStatus === "CANCELLED" && order.payments.length > 0 ? <p className="form-message">This cancelled Order retains its actual Payment history. Use Refund requests to record an authorized financial refund.</p> : null}</section>;
}

export function OrderDetailWorkspace({ order, actor, actions, errorMessage }: { readonly order: OrderDetailViewModel; readonly actor: OrdersActorViewModel; readonly actions?: OrderDetailActions; readonly errorMessage?: string }) {
  if (errorMessage) return <AppShell actor={actor} businessName={`Business · ${order.businessId ? order.businessId.slice(0, 8) : "context"}`} activePath="orders"><header className="page-heading order-detail-page-heading"><div><Link className="back-link" href={order.businessId && order.locationId ? `/orders?businessId=${encodeURIComponent(order.businessId)}&locationId=${encodeURIComponent(order.locationId)}` : "/orders"}><Icon name="chevron" />Back to Orders</Link><p className="page-eyebrow">Commerce · Order detail</p><h1>Order detail</h1><p>Order projections are only available inside the verified Business and Location.</p></div></header><section className="orders-surface orders-state-surface error-state" role="alert"><span className="state-icon"><Icon name="activity" /></span><h2>Order detail unavailable</h2><p>{errorMessage}</p></section></AppShell>;
  return <AppShell actor={actor} businessName={`Business · ${order.businessId.slice(0, 8)}`} selection={{ businessId: order.businessId, locationId: order.locationId }} activePath="orders">
    <header className="page-heading order-detail-page-heading"><div><Link className="back-link" href={`/orders?businessId=${encodeURIComponent(order.businessId)}&locationId=${encodeURIComponent(order.locationId)}`}><Icon name="chevron" />Back to Orders</Link><p className="page-eyebrow">Commerce · {orderChannelLabel(order.channel)}</p><h1 className="mono">{order.id}</h1><p>Created {dateTimeLabel(order.createdAt)} by {order.createdByLabel}.</p></div><div className="order-detail-heading-side"><StatusBadges order={order} /><LifecycleActions order={order} actor={actor} actions={actions} /></div></header>
    <OrderSummary order={order} />
    {order.refundSummary ? <RefundFinancialSummary summary={order.refundSummary} compact /> : null}
    <div className="order-detail-actions"><Link className="secondary-button" href={`/returns?businessId=${encodeURIComponent(order.businessId)}&locationId=${encodeURIComponent(order.locationId)}&orderId=${encodeURIComponent(order.id)}`}>{order.fulfillmentStatus === "FULFILLED" ? "Returns & refunds" : "Refund requests"}</Link></div>
    <OrderReturnsSummary order={order} />
    <div className="order-detail-columns"><OrderItems order={order} /><PaymentHistory order={order} /></div>
    <PaymentCollection order={order} action={actions?.recordOrderPayment} />
  </AppShell>;
}
