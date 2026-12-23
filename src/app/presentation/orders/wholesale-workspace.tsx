"use client";

import { useActionState, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { Button, Input, Label, TextField } from "react-aria-components";
import { useRouter } from "next/navigation";
import { AppShell } from "../app-shell";
import { Icon } from "../icons";
import {
  exactPreviewTotal,
  formatOrderMoney,
  formatOrderQuantity,
  getOrderAttemptKey,
  isIdempotencyConflict,
  minorUnits,
  orderPaymentMethodLabel,
  orderPaymentTermsLabel,
  parseOrderMoneyInput,
  wholesaleCreateErrorMessage,
} from "./orders-presentation";
import { V1_OPERATING_CURRENCY, type MoneySnapshot } from "../../../shared/primitives/money";
import type {
  OrderTargetType,
  WholesaleCreateState,
  WholesaleSellableViewModel,
  WholesaleWorkspaceActions,
  WholesaleWorkspaceViewModel,
} from "./orders-view-model";

const initialCreateState: WholesaleCreateState = { status: "IDLE" };
const PAYMENT_METHODS = ["CASH", "GCASH", "MAYA", "BANK_TRANSFER", "CARD"] as const;
const PAYMENT_TERMS = ["PAY_NOW", "COD", "CREDIT_AR"] as const;

interface DraftLine {
  readonly key: string;
  readonly targetType: OrderTargetType;
  readonly targetId: string;
  readonly name: string;
  readonly sku: string;
  readonly availableQuantity: string;
  readonly quantity: string;
  readonly negotiatedBaseUnitPrice: string;
  readonly discountPerUnit: string;
}

function identity(targetType: OrderTargetType, id: string): string {
  return `${targetType}:${id}`;
}

function safeBigInt(value: string): bigint {
  try {
    return BigInt(value);
  } catch {
    return BigInt(-1);
  }
}

function quantityInput(value: string, delta: bigint): string {
  const current = safeBigInt(value);
  const next = current < BigInt(0) ? BigInt(1) : current + delta;
  return next < BigInt(1) ? "1" : next.toString();
}

function moneyInput(minor: string): string {
  try {
    const value = BigInt(minor);
    const negative = value < BigInt(0);
    const absolute = negative ? -value : value;
    return `${negative ? "-" : ""}${absolute / BigInt(100)}.${(absolute % BigInt(100)).toString().padStart(2, "0")}`;
  } catch {
    return "0.00";
  }
}

function snapshotOrZero(result: ReturnType<typeof parseOrderMoneyInput>): MoneySnapshot {
  return result.ok ? result.snapshot : { minorUnits: "0", currency: V1_OPERATING_CURRENCY };
}

function ProductGlyph({ item }: { readonly item: WholesaleSellableViewModel }) {
  return <span className={`wholesale-item-glyph${item.targetType === "BUNDLE" ? " is-bundle" : ""}`}><Icon name={item.targetType === "BUNDLE" ? "bundle" : "products"} /></span>;
}

function SellableLookup({
  items,
  query,
  setQuery,
  filter,
  setFilter,
  cart,
  onAdd,
}: {
  readonly items: readonly WholesaleSellableViewModel[];
  readonly query: string;
  readonly setQuery: (value: string) => void;
  readonly filter: "ALL" | OrderTargetType;
  readonly setFilter: (value: "ALL" | OrderTargetType) => void;
  readonly cart: readonly DraftLine[];
  readonly onAdd: (item: WholesaleSellableViewModel) => void;
}) {
  const normalized = query.trim().toLocaleLowerCase();
  const cartQuantities = new Map(cart.map((line) => [line.key, line.quantity]));
  const filtered = items.filter((item) => {
    if (filter !== "ALL" && item.targetType !== filter) return false;
    return !normalized || item.name.toLocaleLowerCase().includes(normalized) || item.sku.toLocaleLowerCase().includes(normalized);
  });
  return <section className="orders-surface wholesale-lookup" aria-labelledby="wholesale-lookup-title"><div className="orders-section-heading"><div><p className="section-kicker">Catalog + Inventory projection</p><h2 id="wholesale-lookup-title">Find Products or Bundles</h2></div><span>{filtered.length} result{filtered.length === 1 ? "" : "s"}</span></div><div className="wholesale-toolbar"><div className="orders-search-field"><Icon name="search" /><label className="sr-only" htmlFor="wholesale-search">Search Products and Bundles</label><input id="wholesale-search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search by name or SKU" /></div><div className="wholesale-kind-tabs" role="tablist" aria-label="Wholesale item type"><button type="button" role="tab" aria-selected={filter === "ALL"} onClick={() => setFilter("ALL")}>All</button><button type="button" role="tab" aria-selected={filter === "PRODUCT"} onClick={() => setFilter("PRODUCT")}>Products</button><button type="button" role="tab" aria-selected={filter === "BUNDLE"} onClick={() => setFilter("BUNDLE")}>Bundles</button></div></div><p className="wholesale-lookup-note"><Icon name="activity" />Available is read from the selected Location. Bundle availability is derived from component Available quantities.</p>{filtered.length === 0 ? <div className="wholesale-empty-results"><Icon name="search" /><p>No active Products or Bundles match this lookup.</p></div> : <ul className="wholesale-result-list">{filtered.map((item) => { const available = safeBigInt(item.availableQuantity); const inCart = safeBigInt(cartQuantities.get(identity(item.targetType, item.id)) ?? "0"); const remaining = available - inCart; const disabled = remaining <= BigInt(0); return <li className="wholesale-result-row" key={identity(item.targetType, item.id)}><ProductGlyph item={item} /><div className="wholesale-result-identity"><strong>{item.name}</strong><span className="mono">{item.sku}</span>{item.componentSummary ? <small>{item.componentSummary}</small> : null}</div><div className="wholesale-reference-prices"><span>Retail ref. <strong>{formatOrderMoney(item.retailPrice)}</strong></span><span>Technician ref. <strong>{formatOrderMoney(item.technicianPrice)}</strong></span>{item.acquisitionCost ? <span>Cost ref. <strong>{formatOrderMoney(item.acquisitionCost)}</strong></span> : null}</div><div className={`wholesale-available${available === BigInt(0) ? " is-empty" : ""}`}><span>Available</span><strong>{formatOrderQuantity(item.availableQuantity)}</strong>{inCart > BigInt(0) ? <small>{formatOrderQuantity(inCart.toString())} in draft</small> : null}</div><Button className="secondary-button" type="button" onPress={() => onAdd(item)} isDisabled={disabled}>{disabled ? "Added" : "Add"}</Button></li>; })}</ul>}</section>;
}

function DraftLines({
  lines,
  onChange,
  onRemove,
}: {
  readonly lines: readonly DraftLine[];
  readonly onChange: (key: string, change: Partial<DraftLine>) => void;
  readonly onRemove: (key: string) => void;
}) {
  if (lines.length === 0) return <div className="wholesale-draft-empty"><span className="state-icon"><Icon name="orders" /></span><h3>No lines in this transient draft</h3><p>Add an active Product or Bundle from the lookup. Nothing is persisted until you confirm the order.</p></div>;
  return <div className="wholesale-draft-lines">{lines.map((line) => { const available = safeBigInt(line.availableQuantity); const quantity = safeBigInt(line.quantity); const price = parseOrderMoneyInput(line.negotiatedBaseUnitPrice); const discount = parseOrderMoneyInput(line.discountPerUnit, true); const lineValid = /^[1-9]\d*$/u.test(line.quantity) && quantity <= available && price.ok && discount.ok && (!discount.ok || !price.ok || minorUnits(discount.snapshot) <= minorUnits(price.snapshot)); return <article className={`wholesale-draft-line${lineValid ? "" : " has-warning"}`} key={line.key}><div className="wholesale-draft-line-heading"><div><ProductGlyph item={{ id: line.targetId, targetType: line.targetType, name: line.name, sku: line.sku, availableQuantity: line.availableQuantity, componentSummary: null, retailPrice: null, technicianPrice: null, acquisitionCost: null }} /><span><strong>{line.name}</strong><small className="mono">{line.sku} · {line.targetType}</small></span></div><Button className="icon-button" aria-label={`Remove ${line.name}`} type="button" onPress={() => onRemove(line.key)}><Icon name="x" /></Button></div><div className="wholesale-draft-fields"><TextField className="form-field" name={`quantity-${line.key}`} value={line.quantity} onChange={(value) => onChange(line.key, { quantity: value })}><Label>Quantity</Label><Input inputMode="numeric" /></TextField><TextField className="form-field" name={`price-${line.key}`} value={line.negotiatedBaseUnitPrice} onChange={(value) => onChange(line.key, { negotiatedBaseUnitPrice: value })}><Label>Negotiated PHP / unit</Label><Input inputMode="decimal" placeholder="Required" /></TextField><TextField className="form-field" name={`discount-${line.key}`} value={line.discountPerUnit} onChange={(value) => onChange(line.key, { discountPerUnit: value })}><Label>Fixed discount / unit</Label><Input inputMode="decimal" placeholder="0.00" /></TextField></div><div className="wholesale-quantity-stepper"><Button className="quantity-button" type="button" onPress={() => onChange(line.key, { quantity: quantityInput(line.quantity, BigInt(-1)) })} aria-label={`Decrease ${line.name} quantity`}>−</Button><span>{formatOrderQuantity(line.quantity)} / {formatOrderQuantity(line.availableQuantity)} Available</span><Button className="quantity-button" type="button" onPress={() => onChange(line.key, { quantity: quantityInput(line.quantity, BigInt(1)) })} isDisabled={quantity >= available} aria-label={`Increase ${line.name} quantity`}>+</Button></div>{lineValid ? null : <p className="wholesale-line-warning">Enter a valid positive quantity within Available, a nonnegative PHP price, and a discount no greater than price.</p>}</article>; })}</div>;
}

function CreateFeedback({ state, onStartNewAttempt }: { readonly state: WholesaleCreateState; readonly onStartNewAttempt: () => void }) {
  if (state.status === "IDLE") return null;
  if (state.status === "SUCCESS") return <p className="form-message is-success" role="status">{state.message}</p>;
  return <p className="form-message is-error" role="alert">{state.message || wholesaleCreateErrorMessage(state.code)}{isIdempotencyConflict(state.code) ? <Button className="text-button" type="button" onPress={onStartNewAttempt}>Start new attempt</Button> : null}</p>;
}

interface WholesaleSubmitLine {
  readonly targetType: OrderTargetType;
  readonly targetId: string;
  readonly quantity: string;
  readonly negotiatedBaseUnitPrice: MoneySnapshot;
  readonly manualDiscountPerUnit: MoneySnapshot | null;
}

interface WholesaleSubmitPayment {
  readonly method: (typeof PAYMENT_METHODS)[number];
  readonly amount: MoneySnapshot;
  readonly externalReference: string | null;
}

interface WholesaleSubmitPayload {
  readonly idempotencyKey: string;
  readonly paymentTerms: (typeof PAYMENT_TERMS)[number];
  readonly lines: readonly WholesaleSubmitLine[];
  readonly payments: readonly WholesaleSubmitPayment[];
}

function draftLineIsReady(line: DraftLine): boolean {
  const available = safeBigInt(line.availableQuantity);
  const quantity = safeBigInt(line.quantity);
  const price = parseOrderMoneyInput(line.negotiatedBaseUnitPrice);
  const discount = parseOrderMoneyInput(line.discountPerUnit, true);
  return quantity > BigInt(0) && quantity <= available && price.ok && discount.ok && minorUnits(discount.snapshot) <= minorUnits(price.snapshot);
}

function wholesalePaymentIsValid(paymentAmount: string, parsedPaymentAmount: ReturnType<typeof parseOrderMoneyInput>, paymentMinor: bigint, totalMinor: bigint, paymentTerms: (typeof PAYMENT_TERMS)[number]): boolean {
  if (paymentAmount.trim() === "") return paymentTerms !== "PAY_NOW";
  if (!parsedPaymentAmount.ok) return false;
  if (paymentMinor <= BigInt(0) || paymentMinor > totalMinor) return false;
  return paymentTerms !== "PAY_NOW" || paymentMinor === totalMinor;
}

function wholesaleCanSubmit(hasActions: boolean, canManageWholesale: boolean, idempotencyKey: string, draftValid: boolean, validPayment: boolean, paymentTerms: (typeof PAYMENT_TERMS)[number], paymentMinor: bigint, totalMinor: bigint): boolean {
  return Boolean(hasActions && canManageWholesale && idempotencyKey && draftValid && validPayment && (paymentTerms !== "PAY_NOW" || paymentMinor === totalMinor));
}

function wholesaleSubmitPayload(idempotencyKey: string, paymentTerms: (typeof PAYMENT_TERMS)[number], lines: readonly DraftLine[], paymentAmount: string, paymentMethod: (typeof PAYMENT_METHODS)[number], parsedPaymentAmount: ReturnType<typeof parseOrderMoneyInput>, externalReference: string): WholesaleSubmitPayload {
  return {
    idempotencyKey,
    paymentTerms,
    lines: lines.map((line) => { const price = parseOrderMoneyInput(line.negotiatedBaseUnitPrice); const discount = parseOrderMoneyInput(line.discountPerUnit, true); return { targetType: line.targetType, targetId: line.targetId, quantity: line.quantity, negotiatedBaseUnitPrice: snapshotOrZero(price), manualDiscountPerUnit: discount.ok && minorUnits(discount.snapshot) > BigInt(0) ? discount.snapshot : null }; }),
    payments: paymentAmount.trim() === "" ? [] : [{ method: paymentMethod, amount: snapshotOrZero(parsedPaymentAmount), externalReference: externalReference.trim() || null }],
  };
}

export function WholesaleWorkspace({ viewModel, actions }: { readonly viewModel: WholesaleWorkspaceViewModel; readonly actions?: WholesaleWorkspaceActions }) {
  const router = useRouter();
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<"ALL" | OrderTargetType>("ALL");
  const [lines, setLines] = useState<readonly DraftLine[]>([]);
  const [paymentTerms, setPaymentTerms] = useState<(typeof PAYMENT_TERMS)[number]>("COD");
  const [paymentMethod, setPaymentMethod] = useState<(typeof PAYMENT_METHODS)[number]>("CASH");
  const [paymentAmount, setPaymentAmount] = useState("");
  const [externalReference, setExternalReference] = useState("");
  const [idempotencyKey, setIdempotencyKey] = useState("");
  const [state, formAction, isPending] = useActionState(actions?.createWholesaleOrder ?? ((_previous: WholesaleCreateState) => Promise.resolve(initialCreateState)), initialCreateState);
  useEffect(() => { if (!idempotencyKey) setIdempotencyKey(getOrderAttemptKey(null)); }, [idempotencyKey]);
  useEffect(() => { if (state.status === "SUCCESS") { setIdempotencyKey(getOrderAttemptKey(null, true)); router.push(`/orders/${encodeURIComponent(state.orderId)}?businessId=${encodeURIComponent(viewModel.selection?.businessId ?? "")}&locationId=${encodeURIComponent(viewModel.selection?.locationId ?? "")}`); } }, [router, state, viewModel.selection]);

  const preview = useMemo(() => exactPreviewTotal(lines), [lines]);
  const parsedPaymentAmount = parseOrderMoneyInput(paymentAmount, true);
  const paymentMinor = parsedPaymentAmount.ok ? minorUnits(parsedPaymentAmount.snapshot) : BigInt(-1);
  const totalMinor = minorUnits(preview.total);
  const validPayment = wholesalePaymentIsValid(paymentAmount, parsedPaymentAmount, paymentMinor, totalMinor, paymentTerms);
  useEffect(() => {
    if (paymentTerms === "PAY_NOW" && preview.valid) setPaymentAmount(moneyInput(preview.total.minorUnits));
    if (paymentTerms !== "PAY_NOW" && paymentAmount === moneyInput(preview.total.minorUnits)) setPaymentAmount("");
    // INVARIANT: The amount is presentation input; the server derives and checks the final total.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paymentTerms, preview.total.minorUnits, preview.valid]);

  const draftValid = preview.valid && lines.every((line) => draftLineIsReady(line));
  const canSubmit = wholesaleCanSubmit(Boolean(actions), viewModel.actor.canManageWholesale, idempotencyKey, draftValid, validPayment, paymentTerms, paymentMinor, totalMinor);
  const payload = wholesaleSubmitPayload(idempotencyKey, paymentTerms, lines, paymentAmount, paymentMethod, parsedPaymentAmount, externalReference);

  function addItem(item: WholesaleSellableViewModel) {
    const key = identity(item.targetType, item.id);
    setLines((current) => current.some((line) => line.key === key) ? current : [...current, { key, targetType: item.targetType, targetId: item.id, name: item.name, sku: item.sku, availableQuantity: item.availableQuantity, quantity: "1", negotiatedBaseUnitPrice: "", discountPerUnit: "" }]);
  }
  function updateLine(key: string, change: Partial<DraftLine>) { setLines((current) => current.map((line) => line.key === key ? { ...line, ...change } : line)); }
  function removeLine(key: string) { setLines((current) => current.filter((line) => line.key !== key)); }
  function startNewAttempt() { setIdempotencyKey((current) => getOrderAttemptKey(current, true)); }

  if (viewModel.state === "ERROR") return <AppShell actor={viewModel.actor} businessName={viewModel.businessName} activePath="orders"><header className="page-heading"><div><p className="page-eyebrow">Commerce · Wholesale</p><h1>New Wholesale Order</h1><p>Wholesale creation is restricted to the accepted owner/manager command boundary.</p></div></header><section className="orders-surface orders-state-surface error-state" role="alert"><span className="state-icon"><Icon name="activity" /></span><h2>Wholesale workspace unavailable</h2><p>{viewModel.errorMessage}</p></section></AppShell>;
  if (viewModel.state === "EMPTY") return <AppShell actor={viewModel.actor} businessName={viewModel.businessName} selection={viewModel.selection} activePath="orders"><header className="page-heading"><div><Link className="back-link" href={`/orders?businessId=${encodeURIComponent(viewModel.selection?.businessId ?? "")}&locationId=${encodeURIComponent(viewModel.selection?.locationId ?? "")}`}><Icon name="chevron" />Back to Orders</Link><p className="page-eyebrow">Commerce · Wholesale</p><h1>New Wholesale Order</h1><p>No active sellable Products or Bundles are available at this Location.</p></div></header><section className="orders-surface orders-state-surface"><span className="state-icon"><Icon name="inventory" /></span><h2>No sellable items</h2><p>Configure an active Catalog item and current Available stock before reserving a Wholesale Order.</p></section></AppShell>;

  return <AppShell actor={viewModel.actor} businessName={viewModel.businessName} selection={viewModel.selection} activePath="orders"><header className="page-heading wholesale-page-heading"><div><Link className="back-link" href={`/orders?businessId=${encodeURIComponent(viewModel.selection?.businessId ?? "")}&locationId=${encodeURIComponent(viewModel.selection?.locationId ?? "")}`}><Icon name="chevron" />Back to Orders</Link><p className="page-eyebrow">Commerce · Wholesale · {viewModel.locationLabel}</p><h1>New Wholesale Order</h1><p>Negotiate per-unit PHP prices, reserve current Available stock, and optionally apply one actual initial Payment.</p></div><span className="wholesale-guard"><Icon name="check" />Owner / Manager workflow</span></header><div className="wholesale-workspace"><SellableLookup items={viewModel.items} query={query} setQuery={setQuery} filter={filter} setFilter={setFilter} cart={lines} onAdd={addItem} /><section className="orders-surface wholesale-draft-panel" aria-labelledby="wholesale-draft-title"><div className="orders-section-heading"><div><p className="section-kicker">Transient client draft</p><h2 id="wholesale-draft-title">Order lines</h2></div><span>{lines.length} line{lines.length === 1 ? "" : "s"}</span></div><DraftLines lines={lines} onChange={updateLine} onRemove={removeLine} /><form className="wholesale-create-form" action={formAction}><input type="hidden" name="payload" value={JSON.stringify(payload)} readOnly /><div className="wholesale-form-section"><div className="wholesale-form-section-heading"><div><p className="section-kicker">Commercial terms</p><h3>Payment terms</h3></div><span>PHP · exact minor units</span></div><label className="orders-filter-field"><span>Terms</span><select value={paymentTerms} onChange={(event) => { const next = PAYMENT_TERMS.find((entry) => entry === event.target.value); if (next) setPaymentTerms(next); }}>{PAYMENT_TERMS.map((value) => <option key={value} value={value}>{orderPaymentTermsLabel(value)}</option>)}</select></label><p className="form-help">PAY_NOW requires one actual Payment equal to the authoritative order total. COD and CREDIT_AR may start with no Payment or one partial/final Payment.</p></div><div className="wholesale-form-section"><div className="wholesale-form-section-heading"><div><p className="section-kicker">Optional actual tender</p><h3>Initial Payment</h3></div><span>At most one record</span></div><div className="order-payment-form-grid"><label className="orders-filter-field"><span>Method</span><select value={paymentMethod} onChange={(event) => { const next = PAYMENT_METHODS.find((entry) => entry === event.target.value); if (next) setPaymentMethod(next); }}>{PAYMENT_METHODS.map((value) => <option key={value} value={value}>{orderPaymentMethodLabel(value)}</option>)}</select></label><TextField className="form-field" name="initialPaymentAmount" value={paymentAmount} onChange={setPaymentAmount}><Label>Applied amount</Label><Input inputMode="decimal" placeholder={paymentTerms === "PAY_NOW" ? "Order total" : "Leave blank"} /></TextField><TextField className="form-field" name="initialPaymentReference" value={externalReference} onChange={setExternalReference}><Label>External reference <span className="field-optional">optional</span></Label><Input placeholder="Receipt or bank reference" /></TextField></div>{paymentAmount && !validPayment ? <p className="form-message is-error" role="alert">{paymentTerms === "PAY_NOW" ? "PAY_NOW amount must equal the exact preview total." : "Initial Payment must be positive and no greater than the preview total."}</p> : null}</div><div className="wholesale-total-review"><span>Client preview · server re-derives</span><strong>{formatOrderMoney(preview.total)}</strong><small>{draftValid ? "All lines are ready to submit." : "Complete each quantity, negotiated price, and discount before confirming."}</small></div><CreateFeedback state={state} onStartNewAttempt={startNewAttempt} /><footer className="wholesale-create-footer"><span>Draft only until confirmation · no deferred Payment is created.</span><Button className="primary-button" type="submit" isPending={isPending} isDisabled={!canSubmit}>{isPending ? "Reserving…" : "Reserve Wholesale Order"}</Button></footer></form></section></div></AppShell>;
}
