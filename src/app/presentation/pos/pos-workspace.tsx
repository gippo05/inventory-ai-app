"use client";

import { useActionState, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Button, Input, Label, Tab, TabList, TabPanel, Tabs, TextField } from "react-aria-components";
import { AppShell } from "../app-shell";
import { Icon } from "../icons";
import {
  POS_PAYMENT_METHODS,
  addPosCartItem,
  cartAfterPosCheckout,
  calculateCashChange,
  calculatePosCartPreview,
  defaultPosPriceTier,
  formatPosMoney,
  formatPosQuantity,
  getPosCheckoutAttemptKey,
  paymentAmountForTotal,
  posPaymentMethodLabel,
  posPriceTierLabel,
  presentPosCheckoutError,
  priceForTier,
  removePosCartLine,
  setPosCartLineTier,
  syncPosCartItems,
  typedPosLineIdentity,
  updatePosCartLineQuantity,
} from "./pos-presentation";
import type {
  PosCartLine,
  PosCheckoutAction,
  PosCheckoutErrorCode,
  PosCheckoutPayload,
  PosCheckoutState,
  PosPaymentMethod,
  PosPriceTier,
  PosSaleResultViewModel,
  PosSellableViewModel,
  PosWorkspaceActions,
  PosWorkspaceViewModel,
} from "./pos-view-model";

type PosItemFilter = "ALL" | "PRODUCT" | "BUNDLE";

const initialCheckoutState: PosCheckoutState = { status: "IDLE" };
const noCheckoutAction: PosCheckoutAction = async () => ({
  status: "ERROR",
  code: "NOT_AUTHORIZED",
  message: "This checkout is not available in the current workspace.",
  cartPreserved: true,
});

function readQuantity(value: string): bigint {
  try {
    const parsed = BigInt(value);
    return parsed > BigInt(0) ? parsed : BigInt(0);
  } catch {
    return BigInt(0);
  }
}

function ProductGlyph({ item }: { readonly item: PosSellableViewModel }) {
  return (
    <span className={`pos-item-glyph${item.targetType === "BUNDLE" ? " is-bundle" : ""}`} role="img" aria-label={`${item.name} ${item.targetType === "BUNDLE" ? "bundle" : "product"}`}>
      <Icon name={item.targetType === "BUNDLE" ? "bundle" : "products"} />
      {item.hasImage ? <span className="pos-image-indicator" aria-hidden="true" /> : null}
    </span>
  );
}

function ItemKind({ targetType }: { readonly targetType: PosSellableViewModel["targetType"] }) {
  return <span className={`kind-badge kind-${targetType.toLocaleLowerCase()}`}>{targetType === "PRODUCT" ? "Product" : "Bundle"}</span>;
}

function Availability({ item }: { readonly item: PosSellableViewModel }) {
  const available = readQuantity(item.availableQuantity);
  return (
    <div className={`pos-availability${available === BigInt(0) ? " is-empty" : ""}`}>
      <span>{available === BigInt(0) ? "No Available stock" : "Available"}</span>
      <strong>{formatPosQuantity(available)}</strong>
    </div>
  );
}

function PricePair({ item }: { readonly item: PosSellableViewModel }) {
  return (
    <dl className="pos-result-prices">
      <div><dt>Retail</dt><dd>{formatPosMoney(item.retailPrice)}</dd></div>
      <div><dt>Technician</dt><dd>{formatPosMoney(item.technicianPrice)}</dd></div>
    </dl>
  );
}

function ResultRow({
  item,
  cartQuantity,
  onAdd,
}: {
  readonly item: PosSellableViewModel;
  readonly cartQuantity: string | undefined;
  readonly onAdd: () => void;
}) {
  const available = readQuantity(item.availableQuantity);
  const inCart = cartQuantity ? readQuantity(cartQuantity) : BigInt(0);
  const tier = defaultPosPriceTier(item);
  const unavailableReason = available === BigInt(0)
    ? "No Available stock"
    : tier === null
      ? "Price not configured"
      : inCart >= available
        ? "Cart has all Available units"
        : null;
  return (
    <li className="pos-result-row">
      <ProductGlyph item={item} />
      <div className="pos-result-identity">
        <div className="pos-result-title"><strong>{item.name}</strong><ItemKind targetType={item.targetType} /></div>
        <span className="mono">{item.sku}</span>
        {item.componentCount !== undefined ? <small>{item.componentCount} component{item.componentCount === 1 ? "" : "s"} · derived availability</small> : null}
      </div>
      <PricePair item={item} />
      <Availability item={item} />
      <div className="pos-result-action">
        <Button className="secondary-button pos-add-button" onPress={onAdd} isDisabled={unavailableReason !== null} type="button" aria-label={`Add ${item.name} to sale`}>
          <Icon name="plus" />Add
        </Button>
        {unavailableReason ? <span>{unavailableReason}</span> : null}
      </div>
    </li>
  );
}

function ResultLoadingState() {
  return (
    <section className="pos-surface pos-state-surface" aria-busy="true" aria-label="Loading POS items">
      <span className="state-icon"><Icon name="search" /></span>
      <h2>Loading sellable items</h2>
      <p>Reading the current Product, Bundle, price, and Available projections.</p>
    </section>
  );
}

function ResultEmptyState({ query }: { readonly query: string }) {
  return (
    <div className="pos-filtered-empty" role="status">
      <Icon name="search" />
      <h3>{query ? "No matching sellable items" : "No sellable items found"}</h3>
      <p>{query ? "Try a different Product name or SKU." : "Active Products and Bundles with current POS data will appear here."}</p>
    </div>
  );
}

function LoadingWorkspace({ viewModel }: { readonly viewModel: PosWorkspaceViewModel }) {
  return (
    <AppShell actor={viewModel.actor} businessName={viewModel.businessName} activePath="pos">
      <header className="page-heading">
        <div><p className="page-eyebrow">Commerce · Physical Store</p><h1>Point of sale</h1><p>Loading the current POS workspace.</p></div>
      </header>
      <ResultLoadingState />
    </AppShell>
  );
}

function ErrorWorkspace({ viewModel }: { readonly viewModel: PosWorkspaceViewModel }) {
  return (
    <AppShell actor={viewModel.actor} businessName={viewModel.businessName} activePath="pos">
      <header className="page-heading">
        <div><p className="page-eyebrow">Commerce · Physical Store</p><h1>Point of sale</h1><p>Physical Store checkout is kept separate from the wider Orders workflow.</p></div>
      </header>
      <section className="pos-surface pos-state-surface error-state" role="alert">
        <span className="state-icon"><Icon name="activity" /></span>
        <h2>POS data unavailable</h2>
        <p>{viewModel.errorMessage ?? "POS data could not be loaded. No business data was changed."}</p>
        <Button className="secondary-button" onPress={() => window.location.reload()} type="button">Try again</Button>
      </section>
    </AppShell>
  );
}

function EmptyWorkspace({ viewModel }: { readonly viewModel: PosWorkspaceViewModel }) {
  return (
    <AppShell actor={viewModel.actor} businessName={viewModel.businessName} selection={viewModel.selection} activePath="pos">
      <header className="page-heading">
        <div><p className="page-eyebrow">Commerce · Physical Store</p><h1>Point of sale</h1><p>Search active Products and Bundles, review Available stock, and complete a PAY_NOW sale.</p></div>
        <span className="pos-workflow-badge"><span />PAY_NOW · PHP</span>
      </header>
      <section className="pos-surface pos-state-surface">
        <span className="state-icon"><Icon name="pos" /></span>
        <h2>No sellable items yet</h2>
        <p>Create an active Product or Bundle with a configured PHP selling price before starting a physical sale.</p>
      </section>
    </AppShell>
  );
}

function CheckoutSuccess({ result, onNewSale }: { readonly result: PosSaleResultViewModel; readonly onNewSale: () => void }) {
  const payment = result.payments[0];
  return (
    <section className="pos-success-layout" aria-labelledby="pos-success-title" role="status" aria-live="polite">
      <div className="pos-surface pos-success-header">
        <div className="pos-success-mark" aria-hidden="true"><Icon name="check" /></div>
        <div><p className="page-eyebrow">Physical Store · Fulfilled</p><h2 id="pos-success-title">Sale completed</h2><p>The sale was confirmed and the current Available projection has been refreshed.</p></div>
        <Button className="primary-button" onPress={onNewSale} type="button"><Icon name="plus" />New Sale</Button>
      </div>

      <div className="pos-success-grid">
        <section className="pos-surface" aria-labelledby="pos-confirmation-title">
          <div className="pos-section-heading"><div><p className="section-kicker">Confirmation</p><h3 id="pos-confirmation-title">Sale details</h3></div><span className="status-badge status-active">Paid</span></div>
          <dl className="pos-confirmation-list">
            <div><dt>Order ID</dt><dd className="mono">{result.orderId}</dd></div>
            <div><dt>Completed</dt><dd>{new Date(result.completedAt).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" })}</dd></div>
            <div><dt>Total</dt><dd className="pos-total-value">{formatPosMoney(result.totalAmount)}</dd></div>
            <div><dt>Paid</dt><dd>{formatPosMoney(result.paidAmount)}</dd></div>
            <div><dt>Outstanding</dt><dd className="pos-outstanding-value">{formatPosMoney(result.outstandingAmount)}</dd></div>
            <div><dt>Payment method</dt><dd>{payment ? posPaymentMethodLabel(payment.method) : "—"}</dd></div>
          </dl>
        </section>

        <section className="pos-surface" aria-labelledby="pos-purchased-title">
          <div className="pos-section-heading"><div><p className="section-kicker">Immutable snapshot</p><h3 id="pos-purchased-title">Purchased lines</h3></div><span>{result.items.length} line{result.items.length === 1 ? "" : "s"}</span></div>
          <ul className="pos-confirmed-lines">
            {result.items.map((item) => (
              <li key={`${item.targetType}:${item.targetId}`}>
                <div><strong>{item.name}</strong><span className="mono">{item.sku}</span></div>
                <span>{formatPosQuantity(item.quantity)} × {posPriceTierLabel(item.selectedPriceTier)}</span>
                <span className="pos-confirmed-line-total">{formatPosMoney(item.lineTotal)}</span>
                {item.manualDiscountPerUnit.minorUnits !== "0" ? <small>Discount {formatPosMoney(item.manualDiscountPerUnit)} / unit · Final {formatPosMoney(item.finalUnitPrice)}</small> : null}
              </li>
            ))}
          </ul>
        </section>
      </div>
    </section>
  );
}

function linePreviewReason(reason: string): string {
  if (reason === "PRICE_NOT_CONFIGURED") return "Choose a configured price tier.";
  if (reason === "INVALID_QUANTITY") return "Enter a positive whole quantity.";
  if (reason === "INVALID_DISCOUNT") return "Enter a valid fixed PHP amount.";
  if (reason === "DISCOUNT_TOO_LARGE") return "Discount cannot exceed the base price.";
  if (reason === "MONEY_OUT_OF_RANGE") return "Amount is outside the supported range.";
  return "Price currency is unavailable.";
}

function cartLineLatestItem(viewModel: PosWorkspaceViewModel, line: PosCartLine): PosSellableViewModel | undefined {
  return viewModel.items.find((item) => typedPosLineIdentity(item.targetType, item.id) === line.key);
}

export function PosWorkspace({
  viewModel,
  actions,
}: {
  readonly viewModel: PosWorkspaceViewModel;
  readonly actions?: PosWorkspaceActions;
}) {
  const router = useRouter();
  const [query, setQuery] = useState("");
  const [itemFilter, setItemFilter] = useState<PosItemFilter>("ALL");
  const [cart, setCart] = useState<readonly PosCartLine[]>([]);
  const [paymentMethod, setPaymentMethod] = useState<PosPaymentMethod>("CASH");
  const [cashTendered, setCashTendered] = useState("");
  const [reference, setReference] = useState("");
  const [feedback, setFeedback] = useState<{ readonly code: PosCheckoutErrorCode; readonly message: string } | null>(null);
  const [success, setSuccess] = useState<PosSaleResultViewModel | null>(null);
  const [staleLineKeys, setStaleLineKeys] = useState<ReadonlySet<string>>(new Set());
  const [requiresNewAttempt, setRequiresNewAttempt] = useState(false);
  const [idempotencyKey, setIdempotencyKey] = useState<string | null>(null);
  const [refreshingProjection, setRefreshingProjection] = useState(false);
  const handledCheckoutStateRef = useRef<PosCheckoutState>(initialCheckoutState);
  const searchRef = useRef<HTMLInputElement>(null);

  const [checkoutState, formAction, isPending] = useActionState(
    actions?.completePhysicalSale ?? noCheckoutAction,
    initialCheckoutState,
  );

  useEffect(() => {
    setIdempotencyKey((current) => getPosCheckoutAttemptKey(current));
  }, []);

  useEffect(() => {
    const focusSearch = (event: KeyboardEvent) => {
      if (event.key === "/" && document.activeElement?.tagName !== "INPUT" && document.activeElement?.tagName !== "TEXTAREA") {
        event.preventDefault();
        searchRef.current?.focus();
      }
    };
    window.addEventListener("keydown", focusSearch);
    return () => window.removeEventListener("keydown", focusSearch);
  }, []);

  useEffect(() => {
    setRefreshingProjection(false);
  }, [viewModel.items]);

  useEffect(() => {
    if (handledCheckoutStateRef.current === checkoutState) return;
    handledCheckoutStateRef.current = checkoutState;
    if (checkoutState.status === "SUCCESS") {
      setSuccess(checkoutState.result);
      setCart((current) => cartAfterPosCheckout(current, "SUCCESS"));
      setFeedback(null);
      setStaleLineKeys(new Set());
      setRequiresNewAttempt(false);
      setIdempotencyKey(getPosCheckoutAttemptKey(null, true));
      router.refresh();
      return;
    }
    if (checkoutState.status === "ERROR") {
      setSuccess(null);
      setFeedback({ code: checkoutState.code, message: checkoutState.message });
      const presentation = presentPosCheckoutError(checkoutState.code);
      if (presentation.requiresReview && (checkoutState.code === "PRICE_CHANGED" || checkoutState.code === "TARGET_NOT_FOUND" || checkoutState.code === "TARGET_INACTIVE")) {
        setStaleLineKeys(new Set(cart.map((line) => line.key)));
      }
      if (checkoutState.code === "IDEMPOTENCY_CONFLICT") setRequiresNewAttempt(true);
      if (presentation.refreshRecommended) {
        setRefreshingProjection(true);
        router.refresh();
      }
    }
  }, [cart, checkoutState, router]);

  const currentCart = useMemo(() => syncPosCartItems(cart, viewModel.items), [cart, viewModel.items]);
  const filteredItems = useMemo(() => {
    const normalized = query.trim().toLocaleLowerCase();
    return viewModel.items.filter((item) => {
      if (itemFilter !== "ALL" && item.targetType !== itemFilter) return false;
      if (!normalized) return true;
      return item.name.toLocaleLowerCase().includes(normalized) || item.sku.toLocaleLowerCase().includes(normalized);
    });
  }, [itemFilter, query, viewModel.items]);
  const cartPreview = useMemo(() => calculatePosCartPreview(currentCart), [currentCart]);
  const previewByKey = useMemo(() => new Map(cartPreview.lines.map((line) => [line.lineKey, line])), [cartPreview.lines]);
  const currentItemsByKey = useMemo(() => new Map(viewModel.items.map((item) => [typedPosLineIdentity(item.targetType, item.id), item])), [viewModel.items]);
  const stockIssue = currentCart.some((line) => {
    const latest = currentItemsByKey.get(line.key);
    if (!latest) return true;
    return readQuantity(line.quantity) > readQuantity(latest.availableQuantity);
  });
  const cashChange = calculateCashChange(cartPreview.total, cashTendered);
  const checkoutPayload = useMemo<PosCheckoutPayload | null>(() => {
    if (!idempotencyKey || currentCart.length === 0 || !cartPreview.isValid || cartPreview.total.minorUnits === "0" || stockIssue || staleLineKeys.size > 0) return null;
    const lines = currentCart.map((line) => {
      const preview = previewByKey.get(line.key);
      if (!preview || !preview.ok) return null;
      return {
        targetType: line.targetType,
        targetId: line.targetId,
        quantity: preview.quantity.toString(),
        selectedPriceTier: line.selectedPriceTier,
        expectedBaseUnitPrice: preview.baseUnitPrice,
        manualDiscountPerUnit: preview.discountPerUnit.minorUnits === "0" ? null : preview.discountPerUnit,
      };
    });
    if (lines.some((line) => line === null)) return null;
    const amount = paymentAmountForTotal(cartPreview.total);
    return {
      idempotencyKey,
      lines: lines as PosCheckoutPayload["lines"],
      payments: [{ method: paymentMethod, amount, externalReference: paymentMethod === "CASH" ? null : reference.trim() || null }],
    };
  }, [cartPreview, currentCart, idempotencyKey, paymentMethod, previewByKey, reference, staleLineKeys.size, stockIssue]);
  const checkoutPayloadValue = checkoutPayload ? JSON.stringify(checkoutPayload) : "";
  const cashReady = paymentMethod !== "CASH" || cashChange.status === "READY";
  const checkoutBlocked = !checkoutPayload || !cashReady || isPending;
  const firstBlockingMessage = !cartPreview.isValid
    ? "Review the highlighted cart line values."
    : stockIssue
      ? "Available stock changed. Review the requested quantities."
      : staleLineKeys.size > 0
        ? "Review current prices before completing the sale."
        : cartPreview.total.minorUnits === "0"
          ? "A physical sale must have a positive total."
          : paymentMethod === "CASH" && cashChange.status === "MISSING"
            ? "Enter cash tendered to calculate change."
            : paymentMethod === "CASH" && cashChange.status === "INVALID"
              ? "Enter a valid PHP cash amount."
              : paymentMethod === "CASH" && cashChange.status === "INSUFFICIENT"
                ? "Cash tendered is below the checkout total."
                : null;

  function resetAttemptIdentity() {
    setIdempotencyKey(getPosCheckoutAttemptKey(null, true));
  }

  function markEdited() {
    if (requiresNewAttempt) {
      resetAttemptIdentity();
      setRequiresNewAttempt(false);
    }
    setFeedback(null);
    setSuccess(null);
  }

  function addItem(item: PosSellableViewModel) {
    markEdited();
    setCart((current) => addPosCartItem(current, item));
  }

  function updateQuantity(key: string, quantity: string) {
    markEdited();
    setCart((current) => updatePosCartLineQuantity(current, key, quantity));
  }

  function updateTier(key: string, tier: PosPriceTier) {
    markEdited();
    setCart((current) => setPosCartLineTier(current, key, tier));
    setStaleLineKeys((current) => {
      const next = new Set(current);
      next.delete(key);
      return next;
    });
  }

  function reviewPrice(key: string) {
    const line = currentCart.find((candidate) => candidate.key === key);
    const item = line ? currentItemsByKey.get(key) : undefined;
    const latestPrice = line && item ? priceForTier(item, line.selectedPriceTier) : null;
    if (!line || !item || !latestPrice) return;
    markEdited();
    setCart((current) => current.map((candidate) => candidate.key === key ? { ...candidate, item, expectedBaseUnitPrice: latestPrice } : candidate));
    setStaleLineKeys((current) => {
      const next = new Set(current);
      next.delete(key);
      return next;
    });
  }

  function removeItem(key: string) {
    markEdited();
    setCart((current) => removePosCartLine(current, key));
    setStaleLineKeys((current) => {
      const next = new Set(current);
      next.delete(key);
      return next;
    });
  }

  function clearCart() {
    markEdited();
    setCart([]);
    setStaleLineKeys(new Set());
  }

  function newSale() {
    setCart([]);
    setSuccess(null);
    setFeedback(null);
    setStaleLineKeys(new Set());
    setRequiresNewAttempt(false);
    setPaymentMethod("CASH");
    setCashTendered("");
    setReference("");
    resetAttemptIdentity();
    searchRef.current?.focus();
  }

  function startNewAttempt() {
    resetAttemptIdentity();
    setRequiresNewAttempt(false);
    setFeedback(null);
  }

  if (viewModel.state === "LOADING") return <LoadingWorkspace viewModel={viewModel} />;
  if (viewModel.state === "ERROR") return <ErrorWorkspace viewModel={viewModel} />;
  if (viewModel.state === "EMPTY") return <EmptyWorkspace viewModel={viewModel} />;

  return (
    <AppShell actor={viewModel.actor} businessName={viewModel.businessName} selection={viewModel.selection} activePath="pos">
      <header className="page-heading pos-page-heading">
        <div><p className="page-eyebrow">Commerce · Physical Store · {viewModel.locationLabel}</p><h1>Point of sale</h1><p>Search active sellables, review the latest price and Available signal, then complete a PAY_NOW handoff.</p></div>
        <div className="pos-heading-meta"><span className="pos-workflow-badge"><span />PAY_NOW · PHP</span><span className="pos-role-note">{viewModel.actor.roleLabel}{viewModel.actor.canApplyManualDiscount ? " · manual discounts enabled" : " · no manual discounts"}</span></div>
      </header>

      {success ? <CheckoutSuccess result={success} onNewSale={newSale} /> : (
        <div className="pos-workspace">
          <section className="pos-surface pos-selection-panel" aria-labelledby="pos-selection-title">
            <div className="pos-section-heading pos-selection-heading"><div><p className="section-kicker">Sellable lookup</p><h2 id="pos-selection-title">Products &amp; bundles</h2></div><span className="pos-section-meta" aria-live="polite">{filteredItems.length} result{filteredItems.length === 1 ? "" : "s"}</span></div>
            <div className="pos-toolbar">
              <TextField className="pos-search" value={query} onChange={setQuery}>
                <Label className="sr-only">Search Products and Bundles by name or SKU</Label>
                <Icon name="search" />
                <Input ref={searchRef} placeholder="Search by product name or SKU…" />
                <kbd>/</kbd>
              </TextField>
              <Tabs className="pos-kind-tabs" selectedKey={itemFilter} onSelectionChange={(key) => setItemFilter(key as PosItemFilter)}>
                <TabList aria-label="POS item type"><Tab id="ALL">All</Tab><Tab id="PRODUCT">Products</Tab><Tab id="BUNDLE">Bundles</Tab></TabList>
                <TabPanel id="ALL" className="sr-only">All Products and Bundles</TabPanel>
                <TabPanel id="PRODUCT" className="sr-only">Products only</TabPanel>
                <TabPanel id="BUNDLE" className="sr-only">Bundles only</TabPanel>
              </Tabs>
            </div>
            <p className="pos-lookup-note"><Icon name="inventory" /> Available is the sellable stock signal. Bundle availability is derived from component Available quantities.</p>
            {filteredItems.length === 0 ? <ResultEmptyState query={query} /> : <ul className="pos-result-list" aria-label="POS product and bundle results">{filteredItems.map((item) => <ResultRow key={typedPosLineIdentity(item.targetType, item.id)} item={item} cartQuantity={currentCart.find((line) => line.key === typedPosLineIdentity(item.targetType, item.id))?.quantity} onAdd={() => addItem(item)} />)}</ul>}
          </section>

          <section className="pos-surface pos-cart-panel" aria-labelledby="pos-cart-title">
            <form action={formAction}>
              <input type="hidden" name="payload" value={checkoutPayloadValue} readOnly />
              <div className="pos-section-heading pos-cart-heading"><div><p className="section-kicker">Temporary checkout</p><h2 id="pos-cart-title">Current sale</h2></div><div className="pos-cart-heading-actions"><span>{currentCart.length} line{currentCart.length === 1 ? "" : "s"}</span>{currentCart.length > 0 ? <Button className="text-button" onPress={clearCart} type="button">Clear cart</Button> : null}</div></div>

              {currentCart.length === 0 ? <div className="pos-cart-empty"><span className="state-icon"><Icon name="pos" /></span><h3>No items in this sale</h3><p>Select a Product or Bundle from the lookup. This cart is temporary and does not reserve stock.</p></div> : (
                <div className="pos-cart-lines">
                  {currentCart.map((line) => {
                    const preview = previewByKey.get(line.key);
                    const latestItem = cartLineLatestItem(viewModel, line);
                    const itemForAvailability = latestItem ?? line.item;
                    const available = readQuantity(itemForAvailability.availableQuantity);
                    const quantity = readQuantity(line.quantity);
                    const isUnavailable = latestItem === undefined;
                    const isOverAvailable = !isUnavailable && quantity > available;
                    const latestPrice = latestItem ? priceForTier(latestItem, line.selectedPriceTier) : null;
                    const isStale = staleLineKeys.has(line.key);
                    return (
                      <article className={`pos-cart-line${isStale || isUnavailable || isOverAvailable ? " has-warning" : ""}`} key={line.key}>
                        <div className="pos-cart-line-top"><ProductGlyph item={line.item} /><div className="pos-cart-line-identity"><strong>{line.item.name}</strong><span className="mono">{line.item.sku}</span></div><Button className="icon-button" onPress={() => removeItem(line.key)} aria-label={`Remove ${line.item.name} from sale`} type="button"><Icon name="x" /></Button></div>
                        <div className="pos-cart-line-controls">
                          <label className="pos-field pos-tier-field"><span>Price tier</span><select value={line.selectedPriceTier} onChange={(event) => updateTier(line.key, event.target.value as PosPriceTier)} aria-label={`${line.item.name} price tier`}>
                            <option value="RETAIL" disabled={!latestItem?.retailPrice && !line.item.retailPrice}>Retail{latestItem?.retailPrice || line.item.retailPrice ? "" : " · not configured"}</option>
                            <option value="TECHNICIAN" disabled={!latestItem?.technicianPrice && !line.item.technicianPrice}>Technician{latestItem?.technicianPrice || line.item.technicianPrice ? "" : " · not configured"}</option>
                          </select></label>
                          <div className="pos-quantity-field"><span>Quantity</span><div className="pos-quantity-control"><Button className="quantity-button" onPress={() => updateQuantity(line.key, quantity > BigInt(1) ? (quantity - BigInt(1)).toString() : line.quantity)} isDisabled={quantity <= BigInt(1)} aria-label={`Decrease ${line.item.name} quantity`} type="button">−</Button><input value={line.quantity} onChange={(event) => updateQuantity(line.key, event.target.value)} aria-label={`${line.item.name} quantity`} inputMode="numeric" /><Button className="quantity-button" onPress={() => updateQuantity(line.key, (quantity + BigInt(1)).toString())} isDisabled={quantity >= available} aria-label={`Increase ${line.item.name} quantity`} type="button">+</Button></div></div>
                        </div>
                        {viewModel.actor.canApplyManualDiscount ? <label className="pos-field pos-discount-field"><span>Discount per unit <small>Fixed PHP</small></span><input value={line.manualDiscountInput} onChange={(event) => { markEdited(); setCart((current) => current.map((candidate) => candidate.key === line.key ? { ...candidate, manualDiscountInput: event.target.value } : candidate)); }} placeholder="0.00" inputMode="decimal" aria-label={`${line.item.name} discount per unit`} /></label> : null}
                        {isStale ? <div className="pos-line-review" role="alert"><strong>Price changed</strong><span>{latestPrice ? `Current ${posPriceTierLabel(line.selectedPriceTier)} price: ${formatPosMoney(latestPrice)}` : "Current price is unavailable for this tier."}</span>{latestPrice ? <Button className="text-button" onPress={() => reviewPrice(line.key)} type="button">Review &amp; update line</Button> : null}</div> : null}
                        {isUnavailable ? <div className="pos-line-warning" role="alert">This item is no longer in the active POS projection. Remove it before completing the sale.</div> : null}
                        {isOverAvailable ? <div className="pos-line-warning" role="alert">Requested {formatPosQuantity(quantity)} · Available {formatPosQuantity(available)}. Adjust the quantity.</div> : null}
                        {preview && !preview.ok ? <div className="pos-line-warning" role="alert">{linePreviewReason(preview.reason)}</div> : null}
                        {preview && preview.ok ? <div className="pos-cart-line-total"><span>{formatPosMoney(preview.finalUnitPrice)} each{preview.discountPerUnit.minorUnits !== "0" ? ` · ${formatPosMoney(preview.discountPerUnit)} discount` : ""}</span><strong>{formatPosMoney(preview.lineTotal)}</strong></div> : null}
                      </article>
                    );
                  })}
                </div>
              )}

              <div className="pos-payment-panel" aria-labelledby="pos-payment-title">
                <div className="pos-section-heading"><div><p className="section-kicker">One applied payment</p><h3 id="pos-payment-title">Payment</h3></div><span className="pos-payment-term">PAY_NOW · Outstanding PHP 0</span></div>
                <div className="pos-checkout-total"><span>Checkout total</span><strong>{formatPosMoney(cartPreview.total)}</strong></div>
                <fieldset className="pos-payment-methods"><legend>Payment method</legend><div className="pos-payment-options">{POS_PAYMENT_METHODS.map((method) => <label key={method} className={paymentMethod === method ? "is-selected" : ""}><input type="radio" name="paymentMethod" value={method} checked={paymentMethod === method} onChange={() => { markEdited(); setPaymentMethod(method); }} /> <span>{posPaymentMethodLabel(method)}</span></label>)}</div></fieldset>
                {paymentMethod === "CASH" ? <div className="pos-cash-row"><label className="pos-field"><span>Cash tendered</span><input value={cashTendered} onChange={(event) => { markEdited(); setCashTendered(event.target.value); }} placeholder="0.00" inputMode="decimal" aria-describedby="cash-help" /></label><div className="pos-change-preview" aria-live="polite"><span>Change</span><strong>{cashChange.status === "READY" ? formatPosMoney(cashChange.change) : "—"}</strong></div></div> : <label className="pos-field"><span>Reference <small>Optional</small></span><input value={reference} onChange={(event) => { markEdited(); setReference(event.target.value); }} placeholder="Receipt or transfer reference" maxLength={200} /></label>}
                {paymentMethod === "CASH" ? <p id="cash-help" className="pos-payment-help">The applied Payment amount is the checkout total. Cash tendered and Change are temporary POS facts.</p> : <p className="pos-payment-help">The applied Payment amount equals the checkout total. No provider credentials or card details are collected.</p>}
                {feedback ? <div className="pos-checkout-feedback" role="alert"><strong>{presentPosCheckoutError(feedback.code).title}</strong><p>{feedback.message}</p>{feedback.code === "IDEMPOTENCY_CONFLICT" ? <Button className="text-button" onPress={startNewAttempt} type="button">Start a new checkout attempt</Button> : null}{refreshingProjection ? <span className="pos-refresh-note">Refreshing current POS data…</span> : null}</div> : null}
                {firstBlockingMessage ? <p className="pos-blocking-message" role="status">{firstBlockingMessage}</p> : null}
                <Button className="primary-button pos-complete-button" type="submit" isDisabled={checkoutBlocked} isPending={isPending}><Icon name="check" />{isPending ? "Completing sale…" : "Complete sale"}</Button>
                <p className="pos-submit-help">One Payment method is used for this checkout. Backend pricing, payment, stock, authorization, and idempotency checks remain authoritative.</p>
              </div>
            </form>
          </section>
        </div>
      )}
    </AppShell>
  );
}
