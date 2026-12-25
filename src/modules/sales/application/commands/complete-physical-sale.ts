import { randomUUID } from "node:crypto";

import { Capability, hasCapability } from "../../../organization";
import { asBundleId, asProductId, type BundleId, type CatalogCommerceBundleTarget, type CatalogCommerceProductTarget, type CatalogCommerceReaderFactory, type ProductId } from "../../../catalog";
import { InventoryCommerceWriterError, type InventoryCommerceWriterErrorCode, type InventoryCommerceWriterFactory } from "../../../inventory";
import type { ExecutionContext } from "../../../../shared/primitives/execution-context";
import { systemClock, type Clock } from "../../../../shared/primitives/clock";
import type { BusinessId } from "../../../../shared/primitives/identifiers";
import { Money, V1_OPERATING_CURRENCY } from "../../../../shared/primitives/money";
import { TransactionCommitError, type TransactionCommitErrorReason, type TransactionContext, type TransactionManager } from "../../../../shared/primitives/transaction";
import {
  calculateOrderItemSnapshot, derivePaymentState, multiplyPersistedQuantities, requirePhysicalStorePayNow,
  SalesDomainError, sumOrderItems, type OrderItemSnapshot, type PaymentMethod, type PriceTier, type SalesDomainErrorCode,
} from "../../domain/entities";
import { asOrderId, asOrderItemId, asPaymentId, type OrderId } from "../../domain/identifiers";
import { SalesRepositoryError, type SalesIdempotencyRecord, type SalesRepositoryErrorCode, type SalesRepositoryFactory } from "../ports/sales-repository";
import type { SalesExecutionContextProvider } from "../ports/sales-context";

export const COMPLETE_PHYSICAL_SALE_OPERATION_NAMESPACE = "sales.complete-physical-sale" as const;
export const COMPLETE_PHYSICAL_SALE_EVENT_TYPE = "sales.physical_sale_completed.v1" as const;
export const SALES_INTERNAL_OPERATION_MARKER = COMPLETE_PHYSICAL_SALE_OPERATION_NAMESPACE;

const MAX_PERSISTED_QUANTITY = BigInt("9223372036854775807");
const VALID_TARGET_TYPES = new Set<string>(["PRODUCT", "BUNDLE"]);
const VALID_PRICE_TIERS = new Set<string>(["RETAIL", "TECHNICIAN"]);
const VALID_PAYMENT_METHODS = new Set<string>(["CASH", "GCASH", "MAYA", "BANK_TRANSFER", "CARD"]);

export interface CompletePhysicalSaleLine {
  readonly targetType: "PRODUCT" | "BUNDLE";
  readonly targetId: ProductId | BundleId;
  readonly quantity: bigint;
  readonly selectedPriceTier: PriceTier;
  readonly expectedBaseUnitPrice: Money;
  readonly manualDiscountPerUnit?: Money | null;
}

export interface CompletePhysicalSalePayment {
  readonly method: PaymentMethod;
  readonly amount: Money;
  readonly externalReference?: string | null;
}

export interface CompletePhysicalSaleCommand {
  readonly idempotencyKey: string;
  readonly lines: readonly CompletePhysicalSaleLine[];
  readonly payments: readonly CompletePhysicalSalePayment[];
}

export interface CompletePhysicalSaleItemResult {
  readonly targetType: "PRODUCT" | "BUNDLE";
  readonly targetId: string;
  readonly name: string;
  readonly sku: string;
  readonly quantity: bigint;
  readonly selectedPriceTier: PriceTier;
  readonly baseUnitPrice: Money;
  readonly manualDiscountPerUnit: Money;
  readonly finalUnitPrice: Money;
  readonly lineTotal: Money;
}

export interface CompletePhysicalSalePaymentResult {
  readonly method: PaymentMethod;
  readonly amount: Money;
  readonly externalReference: string | null;
}

export interface CompletePhysicalSaleResult {
  readonly orderId: OrderId;
  readonly channel: "PHYSICAL_STORE";
  readonly fulfillmentStatus: "FULFILLED";
  readonly paymentStatus: "PAID";
  readonly totalAmount: Money;
  readonly paidAmount: Money;
  readonly outstandingAmount: Money;
  readonly items: readonly CompletePhysicalSaleItemResult[];
  readonly payments: readonly CompletePhysicalSalePaymentResult[];
  readonly completedAt: Date;
}

export type CompletePhysicalSaleErrorCode =
  | "UNAUTHENTICATED" | "NOT_AUTHORIZED" | "INVALID_QUANTITY" | "INVALID_CURRENCY" | "EMPTY_SALE"
  | "TARGET_NOT_FOUND" | "TARGET_INACTIVE" | "PRICE_NOT_CONFIGURED" | "PRICE_CHANGED"
  | "MANUAL_DISCOUNT_NOT_AUTHORIZED" | "INVALID_MANUAL_DISCOUNT" | "INVALID_PAYMENT_METHOD"
  | "PAYMENT_REQUIRED" | "INSUFFICIENT_PAYMENT" | "OVERPAYMENT_NOT_SUPPORTED" | "ZERO_TOTAL_SALE_UNSUPPORTED"
  | "INSUFFICIENT_AVAILABLE" | "IDEMPOTENCY_CONFLICT" | "INVALID_STATE" | "PERSISTENCE_FAILED";

export class CompletePhysicalSaleError extends Error {
  constructor(
    readonly code: CompletePhysicalSaleErrorCode,
    options?: { readonly cause?: unknown },
  ) {
    super(`CompletePhysicalSale failed: ${code}`, options);
    this.name = "CompletePhysicalSaleError";
  }
}

interface ResolvedSaleTarget {
  readonly target: CatalogCommerceProductTarget | CatalogCommerceBundleTarget;
  readonly cogs: Money | null;
}

interface ComputedSale {
  readonly itemSnapshots: readonly OrderItemSnapshot[];
  readonly totalAmount: Money;
  readonly payments: readonly CompletePhysicalSalePayment[];
  readonly paymentState: ReturnType<typeof derivePaymentState>;
  readonly demands: readonly { readonly productId: ProductId; readonly quantity: bigint }[];
}

interface CompletePhysicalSaleOutcome {
  readonly kind: "COMPLETE_PHYSICAL_SALE";
  readonly orderId: string;
  readonly channel: "PHYSICAL_STORE";
  readonly fulfillmentStatus: "FULFILLED";
  readonly paymentStatus: "PAID";
  readonly totalAmount: ReturnType<Money["toSnapshot"]>;
  readonly paidAmount: ReturnType<Money["toSnapshot"]>;
  readonly outstandingAmount: ReturnType<Money["toSnapshot"]>;
  readonly items: readonly {
    readonly targetType: "PRODUCT" | "BUNDLE";
    readonly targetId: string;
    readonly name: string;
    readonly sku: string;
    readonly quantity: string;
    readonly selectedPriceTier: PriceTier;
    readonly baseUnitPrice: ReturnType<Money["toSnapshot"]>;
    readonly manualDiscountPerUnit: ReturnType<Money["toSnapshot"]>;
    readonly finalUnitPrice: ReturnType<Money["toSnapshot"]>;
    readonly lineTotal: ReturnType<Money["toSnapshot"]>;
  }[];
  readonly payments: readonly {
    readonly method: PaymentMethod;
    readonly amount: ReturnType<Money["toSnapshot"]>;
    readonly externalReference: string | null;
  }[];
  readonly completedAt: string;
}

const COMMIT_ERROR_MAP = {
  NOT_AUTHORIZED: "NOT_AUTHORIZED",
  INVALID_STATE: "INVALID_STATE",
  CONFLICT: "PERSISTENCE_FAILED",
  PERSISTENCE_FAILED: "PERSISTENCE_FAILED",
} as const satisfies Record<TransactionCommitErrorReason, CompletePhysicalSaleErrorCode>;

const SALES_REPOSITORY_ERROR_MAP = {
  IDEMPOTENCY_CONFLICT: "IDEMPOTENCY_CONFLICT",
  NOT_AUTHORIZED: "NOT_AUTHORIZED",
  INVALID_STATE: "INVALID_STATE",
  PERSISTENCE_FAILED: "PERSISTENCE_FAILED",
} as const satisfies Record<SalesRepositoryErrorCode, CompletePhysicalSaleErrorCode>;

const WRITER_ERROR_MAP = {
  NOT_AUTHORIZED: "NOT_AUTHORIZED",
  INSUFFICIENT_AVAILABLE: "INSUFFICIENT_AVAILABLE",
  VALIDATION_FAILED: "INVALID_STATE",
  INVALID_STATE: "PERSISTENCE_FAILED",
  PERSISTENCE_FAILED: "PERSISTENCE_FAILED",
} as const satisfies Record<InventoryCommerceWriterErrorCode, CompletePhysicalSaleErrorCode>;

const DOMAIN_ERROR_MAP = {
  INVALID_CURRENCY: "INVALID_CURRENCY",
  INVALID_QUANTITY: "INVALID_QUANTITY",
  INVALID_MANUAL_DISCOUNT: "INVALID_MANUAL_DISCOUNT",
  INVALID_PAYMENT: "PAYMENT_REQUIRED",
  OVERPAYMENT_NOT_SUPPORTED: "OVERPAYMENT_NOT_SUPPORTED",
  ZERO_TOTAL_SALE_UNSUPPORTED: "ZERO_TOTAL_SALE_UNSUPPORTED",
  INVALID_ORDER_STATE: "INVALID_STATE",
} as const satisfies Record<SalesDomainErrorCode, CompletePhysicalSaleErrorCode>;

export class CompletePhysicalSale {
  constructor(
    private readonly contexts: SalesExecutionContextProvider,
    private readonly transactions: TransactionManager,
    private readonly salesRepositories: SalesRepositoryFactory,
    private readonly catalogReaders: CatalogCommerceReaderFactory,
    private readonly inventoryWriters: InventoryCommerceWriterFactory,
    private readonly clock: Clock = systemClock,
  ) {}

  async execute(command: CompletePhysicalSaleCommand): Promise<CompletePhysicalSaleResult> {
    const context = await this.contexts.getExecutionContext();
    if (!context) throw new CompletePhysicalSaleError("UNAUTHENTICATED");
    if (!hasCapability(context.role, Capability.PROCESS_SALES)) {
      throw new CompletePhysicalSaleError("NOT_AUTHORIZED");
    }

    const normalized = normalizeCommand(command);
    validateCommand(normalized);
    const requestFingerprint = canonicalFingerprint(normalized, context);

    try {
      return await this.transactions.withinActorTransaction(context.actorId, (transaction) =>
        transaction.withOperationScope(COMPLETE_PHYSICAL_SALE_OPERATION_NAMESPACE, (scopedTransaction) =>
          this.executeScoped(scopedTransaction, context, normalized, requestFingerprint),
        ),
      );
    } catch (error) {
      if (!(error instanceof Error)) throw new CompletePhysicalSaleError("PERSISTENCE_FAILED", { cause: error });
      throw mapCompletePhysicalSaleError(error);
    }
  }

  private async executeScoped(
    scopedTransaction: TransactionContext,
    context: ExecutionContext,
    command: CompletePhysicalSaleCommand,
    requestFingerprint: string,
  ): Promise<CompletePhysicalSaleResult> {
    const sales = this.salesRepositories.forTransaction(scopedTransaction);
    const claim = await sales.claimIdempotency({
      businessId: context.businessId,
      operationNamespace: COMPLETE_PHYSICAL_SALE_OPERATION_NAMESPACE,
      idempotencyKey: command.idempotencyKey,
      requestFingerprint,
      actorId: context.actorId,
    });
    if (claim.kind === "COMMITTED") return decodeOutcome(claim.record, requestFingerprint);

    const catalog = this.catalogReaders.forTransaction(scopedTransaction);
    const resolvedTargets = await resolveTargets(catalog, context.businessId, command.lines);
    const computed = computeSaleChecked(command, resolvedTargets, context);
    const completedAt = this.clock.now();
    const orderId = asOrderId(randomUUID());

    await persistSaleRecords(sales, context, command, computed, orderId, completedAt);
    await this.inventoryWriters.forTransaction(scopedTransaction).fulfillAvailable({
      executionContext: context,
      demands: computed.demands,
      operationNamespace: COMPLETE_PHYSICAL_SALE_OPERATION_NAMESPACE,
      idempotencyKey: command.idempotencyKey,
    });

    const outcome = createOutcome(orderId, computed, completedAt);
    await appendSaleOutboxEvent(sales, context, command.idempotencyKey, orderId, computed.totalAmount, completedAt);
    await sales.completeIdempotency(claim.recordId, outcome);
    return mapOutcome(outcome);
  }
}

async function persistSaleRecords(
  sales: ReturnType<SalesRepositoryFactory["forTransaction"]>,
  context: ExecutionContext,
  command: CompletePhysicalSaleCommand,
  computed: ComputedSale,
  orderId: OrderId,
  completedAt: Date,
): Promise<void> {
  const itemIds = command.lines.map(() => asOrderItemId(randomUUID()));
  const paymentIds = command.payments.map(() => asPaymentId(randomUUID()));
  await sales.createOrder({
    id: orderId, businessId: context.businessId, locationId: context.locationId,
    channel: "PHYSICAL_STORE", paymentTerms: "PAY_NOW", fulfillmentStatus: "FULFILLED",
    totalAmount: computed.totalAmount, createdBy: context.actorId, createdAt: completedAt, fulfilledAt: completedAt,
  });
  await sales.createOrderItems(command.lines.map((_line, index) => ({
    id: itemIds[index]!, orderId, businessId: context.businessId, createdAt: completedAt, ...computed.itemSnapshots[index]!,
  })));
  await sales.createPayments(command.payments.map((payment, index) => ({
    id: paymentIds[index]!, orderId, businessId: context.businessId, method: payment.method,
    amount: payment.amount, externalReference: payment.externalReference ?? null, recordedBy: context.actorId, recordedAt: completedAt,
  })));
}

function appendSaleOutboxEvent(
  sales: ReturnType<SalesRepositoryFactory["forTransaction"]>,
  context: ExecutionContext,
  idempotencyKey: string,
  orderId: OrderId,
  totalAmount: Money,
  completedAt: Date,
): Promise<void> {
  return sales.appendOutboxEvent({
    id: randomUUID(),
    businessId: context.businessId,
    aggregateType: "ORDER",
    aggregateId: orderId,
    eventType: COMPLETE_PHYSICAL_SALE_EVENT_TYPE,
    payload: {
      orderId, businessId: context.businessId, locationId: context.locationId,
      channel: "PHYSICAL_STORE", totalAmount: totalAmount.toSnapshot(), completedAt: completedAt.toISOString(),
    },
    actorId: context.actorId,
    operationNamespace: COMPLETE_PHYSICAL_SALE_OPERATION_NAMESPACE,
    idempotencyKey,
  });
}

function computeSaleChecked(
  command: CompletePhysicalSaleCommand,
  targets: ReadonlyMap<string, ResolvedSaleTarget>,
  context: ExecutionContext,
): ComputedSale {
  try {
    return computeSale(command, targets, context);
  } catch (error) {
    if (error instanceof SalesDomainError) throw new CompletePhysicalSaleError(DOMAIN_ERROR_MAP[error.code]);
    throw error;
  }
}

function normalizeCommand(command: CompletePhysicalSaleCommand): CompletePhysicalSaleCommand {
  return {
    idempotencyKey: typeof command.idempotencyKey === "string" ? command.idempotencyKey.trim() : command.idempotencyKey,
    lines: Array.isArray(command.lines)
      ? command.lines.map((line) => ({ ...line, expectedBaseUnitPrice: line.expectedBaseUnitPrice, manualDiscountPerUnit: line.manualDiscountPerUnit ?? null }))
      : command.lines,
    payments: Array.isArray(command.payments)
      ? command.payments.map((payment) => ({ ...payment, externalReference: payment.externalReference?.trim() || null }))
      : command.payments,
  };
}

function isNonEmptyString(value: string | undefined): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

function hasNonEmptyItems<T>(items: readonly T[] | undefined): boolean {
  return Array.isArray(items) && items.length > 0;
}

function isMissingMoney(value: Money | null | undefined): value is null | undefined {
  return value === null || value === undefined;
}

function validateCommand(command: CompletePhysicalSaleCommand): void {
  if (!isNonEmptyString(command?.idempotencyKey)) throw new CompletePhysicalSaleError("INVALID_STATE");
  if (!hasNonEmptyItems(command.lines)) throw new CompletePhysicalSaleError("EMPTY_SALE");
  if (!hasNonEmptyItems(command.payments)) throw new CompletePhysicalSaleError("PAYMENT_REQUIRED");
  for (const line of command.lines) validateSaleLine(line);
  for (const payment of command.payments) validateSalePayment(payment);
}

function validateSaleLine(line: CompletePhysicalSaleLine): void {
  const validTarget = VALID_TARGET_TYPES.has(line.targetType)
    && isNonEmptyString(line.targetId)
    && VALID_PRICE_TIERS.has(line.selectedPriceTier);
  if (!validTarget) throw new CompletePhysicalSaleError("INVALID_STATE");
  if (typeof line.quantity !== "bigint" || line.quantity <= BigInt(0) || line.quantity > MAX_PERSISTED_QUANTITY) {
    throw new CompletePhysicalSaleError("INVALID_QUANTITY");
  }
  if (isMissingMoney(line.expectedBaseUnitPrice)) throw new CompletePhysicalSaleError("INVALID_STATE");
  validateMoneyInput(line.expectedBaseUnitPrice);
  validateMoneyInput(line.manualDiscountPerUnit);
  if (line.manualDiscountPerUnit?.isNegative()) throw new CompletePhysicalSaleError("INVALID_MANUAL_DISCOUNT");
}

function validateSalePayment(payment: CompletePhysicalSalePayment): void {
  if (!VALID_PAYMENT_METHODS.has(payment.method)) throw new CompletePhysicalSaleError("INVALID_PAYMENT_METHOD");
  validateMoneyInput(payment.amount);
  if (!payment.amount || payment.amount.isNegative() || payment.amount.isZero()) {
    throw new CompletePhysicalSaleError("PAYMENT_REQUIRED");
  }
}

function validateMoneyInput(value: Money | null | undefined): void {
  if (isMissingMoney(value)) return;
  if (!(value instanceof Money) || value.currency !== V1_OPERATING_CURRENCY) {
    throw new CompletePhysicalSaleError("INVALID_CURRENCY");
  }
}

function canonicalFingerprint(command: CompletePhysicalSaleCommand, context: ExecutionContext): string {
  return JSON.stringify({
    operationNamespace: COMPLETE_PHYSICAL_SALE_OPERATION_NAMESPACE,
    businessId: context.businessId,
    locationId: context.locationId,
    lines: command.lines.map((line) => ({
      targetType: line.targetType, targetId: line.targetId, quantity: line.quantity.toString(),
      selectedPriceTier: line.selectedPriceTier, expectedBaseUnitPrice: line.expectedBaseUnitPrice.toSnapshot(),
      manualDiscountPerUnit: line.manualDiscountPerUnit?.toSnapshot() ?? null,
    })),
    payments: command.payments.map((payment) => ({
      method: payment.method, amount: payment.amount.toSnapshot(), externalReference: payment.externalReference ?? null,
    })),
  });
}

function collectTargetIds(lines: readonly CompletePhysicalSaleLine[]) {
  const bundleSet = new Set<string>();
  const products = new Set<string>();
  for (const line of lines) {
    if (line.targetType === "BUNDLE") bundleSet.add(line.targetId);
    else products.add(line.targetId);
  }
  return { bundles: [...bundleSet].toSorted((left, right) => left.localeCompare(right)), products };
}

function computeBundleCogs(
  bundle: CatalogCommerceBundleTarget,
  targets: ReadonlyMap<string, ResolvedSaleTarget>,
): Money | null {
  let cogs: Money = Money.zero(V1_OPERATING_CURRENCY);
  for (const component of bundle.components) {
    const componentTarget = targets.get(targetKey("PRODUCT", component.productId))?.target;
    if (!componentTarget || componentTarget.targetType !== "PRODUCT") throw new CompletePhysicalSaleError("TARGET_NOT_FOUND");
    if (componentTarget.currentCost === null) return null;
    cogs = cogs.plus(componentTarget.currentCost.times(component.requiredQuantity));
  }
  return cogs;
}

async function resolveTargets(
  catalog: ReturnType<CatalogCommerceReaderFactory["forTransaction"]>,
  businessId: BusinessId,
  lines: readonly CompletePhysicalSaleLine[],
): Promise<ReadonlyMap<string, ResolvedSaleTarget>> {
  const { bundles, products } = collectTargetIds(lines);
  const targets = new Map<string, ResolvedSaleTarget>();

  for (const bundleId of bundles) {
    const bundle = await catalog.resolveBundle(businessId, asBundleId(bundleId));
    if (!bundle) throw new CompletePhysicalSaleError("TARGET_NOT_FOUND");
    targets.set(targetKey("BUNDLE", bundleId), { target: bundle, cogs: null });
    for (const component of bundle.components) products.add(component.productId);
  }
  for (const productId of [...products].toSorted((left, right) => left.localeCompare(right))) {
    const product = await catalog.resolveProduct(businessId, asProductId(productId));
    if (!product) throw new CompletePhysicalSaleError("TARGET_NOT_FOUND");
    targets.set(targetKey("PRODUCT", productId), { target: product, cogs: product.currentCost });
  }
  for (const bundleId of bundles) {
    const bundle = targets.get(targetKey("BUNDLE", bundleId))?.target;
    if (!bundle || bundle.targetType !== "BUNDLE") throw new CompletePhysicalSaleError("INVALID_STATE");
    targets.set(targetKey("BUNDLE", bundleId), { target: bundle, cogs: computeBundleCogs(bundle, targets) });
  }
  return targets;
}

function buildOrderItemSnapshot(
  line: CompletePhysicalSaleLine,
  targets: ReadonlyMap<string, ResolvedSaleTarget>,
  context: ExecutionContext,
): OrderItemSnapshot {
  const resolved = targets.get(targetKey(line.targetType, line.targetId));
  if (!resolved || resolved.target.targetType !== line.targetType) throw new CompletePhysicalSaleError("TARGET_NOT_FOUND");
  const target = resolved.target;
  const baseUnitPrice = line.selectedPriceTier === "RETAIL" ? target.currentRetailPrice : target.currentTechnicianPrice;
  if (!baseUnitPrice) throw new CompletePhysicalSaleError("PRICE_NOT_CONFIGURED");
  if (!baseUnitPrice.equals(line.expectedBaseUnitPrice)) throw new CompletePhysicalSaleError("PRICE_CHANGED");
  const discount = line.manualDiscountPerUnit ?? Money.zero(V1_OPERATING_CURRENCY);
  if (!discount.isZero() && !hasCapability(context.role, Capability.APPLY_MANUAL_DISCOUNT)) {
    throw new CompletePhysicalSaleError("MANUAL_DISCOUNT_NOT_AUTHORIZED");
  }
  return calculateOrderItemSnapshot({
    targetType: line.targetType, targetId: line.targetId, nameSnapshot: target.name, skuSnapshot: target.sku,
    quantity: line.quantity, selectedPriceTier: line.selectedPriceTier, baseUnitPrice, manualDiscountPerUnit: discount,
    unitCostSnapshot: resolved.cogs,
    bundleComponentsSnapshot: target.targetType === "BUNDLE"
      ? target.components.map((component) => ({ productId: component.productId, requiredQuantity: component.requiredQuantity }))
      : null,
  });
}

function buildProductDemands(
  lines: readonly CompletePhysicalSaleLine[],
  targets: ReadonlyMap<string, ResolvedSaleTarget>,
): readonly { readonly productId: ProductId; readonly quantity: bigint }[] {
  const demandMap = new Map<ProductId, bigint>();
  for (const line of lines) {
    const target = targets.get(targetKey(line.targetType, line.targetId))?.target;
    if (!target) throw new CompletePhysicalSaleError("TARGET_NOT_FOUND");
    if (target.targetType === "PRODUCT") {
      addDemand(demandMap, target.productId, line.quantity);
    } else {
      for (const component of target.components) {
        addDemand(demandMap, component.productId, multiplyPersistedQuantities(line.quantity, component.requiredQuantity));
      }
    }
  }
  return [...demandMap.entries()]
    .toSorted(([left], [right]) => left.localeCompare(right))
    .map(([productId, quantity]) => ({ productId, quantity }));
}

function computeSale(
  command: CompletePhysicalSaleCommand,
  targets: ReadonlyMap<string, ResolvedSaleTarget>,
  context: ExecutionContext,
): ComputedSale {
  const itemSnapshots = command.lines.map((line) => buildOrderItemSnapshot(line, targets, context));
  const totalAmount = sumOrderItems(itemSnapshots);
  requirePhysicalStorePayNow("PHYSICAL_STORE", "PAY_NOW", totalAmount);
  const paymentState = derivePaymentState(
    totalAmount,
    command.payments.map((payment) => ({ ...payment, externalReference: payment.externalReference ?? null })),
  );
  if (paymentState.paidAmount.compare(totalAmount) < 0) throw new CompletePhysicalSaleError("INSUFFICIENT_PAYMENT");
  if (paymentState.paidAmount.compare(totalAmount) > 0) throw new CompletePhysicalSaleError("OVERPAYMENT_NOT_SUPPORTED");
  return { itemSnapshots, totalAmount, payments: command.payments, paymentState, demands: buildProductDemands(command.lines, targets) };
}

function targetKey(targetType: CompletePhysicalSaleLine["targetType"], targetId: string): string {
  return `${targetType}:${targetId}`;
}

function addDemand(demands: Map<ProductId, bigint>, productId: ProductId, quantity: bigint): void {
  const current = demands.get(productId) ?? BigInt(0);
  const next = current + quantity;
  if (quantity <= BigInt(0) || next > MAX_PERSISTED_QUANTITY) throw new CompletePhysicalSaleError("INVALID_QUANTITY");
  demands.set(productId, next);
}

function createOutcome(orderId: OrderId, computed: ComputedSale, completedAt: Date): CompletePhysicalSaleOutcome {
  return {
    kind: "COMPLETE_PHYSICAL_SALE", orderId, channel: "PHYSICAL_STORE", fulfillmentStatus: "FULFILLED", paymentStatus: "PAID",
    totalAmount: computed.totalAmount.toSnapshot(), paidAmount: computed.paymentState.paidAmount.toSnapshot(),
    outstandingAmount: computed.paymentState.outstandingAmount.toSnapshot(),
    items: computed.itemSnapshots.map((item) => ({
      targetType: item.targetType, targetId: item.targetId, name: item.nameSnapshot, sku: item.skuSnapshot,
      quantity: item.quantity.toString(), selectedPriceTier: item.selectedPriceTier!,
      baseUnitPrice: item.baseUnitPrice.toSnapshot(), manualDiscountPerUnit: item.manualDiscountPerUnit.toSnapshot(),
      finalUnitPrice: item.finalUnitPrice.toSnapshot(), lineTotal: item.lineTotal.toSnapshot(),
    })),
    payments: computed.payments.map((payment) => ({
      method: payment.method, amount: payment.amount.toSnapshot(), externalReference: payment.externalReference ?? null,
    })),
    completedAt: completedAt.toISOString(),
  };
}

function decodeOutcome(record: SalesIdempotencyRecord, requestFingerprint: string): CompletePhysicalSaleResult {
  if (record.requestFingerprint !== requestFingerprint) throw new CompletePhysicalSaleError("IDEMPOTENCY_CONFLICT");
  if (!isOutcome(record.outcome)) throw new CompletePhysicalSaleError("INVALID_STATE");
  return mapOutcome(record.outcome);
}

function isSaleText(value: SalesIdempotencyRecord["outcome"]): value is string {
  return typeof value === "string";
}

function ownSaleValue(record: SalesIdempotencyRecord["outcome"], key: string): SalesIdempotencyRecord["outcome"] {
  if (typeof record !== "object" || record === null || Array.isArray(record)) return undefined;
  const desc = Object.getOwnPropertyDescriptor(record, key);
  return desc && "value" in desc ? desc.value : undefined;
}

function hasSaleOutcomeFields(value: SalesIdempotencyRecord["outcome"]): value is object {
  return ([["kind", "COMPLETE_PHYSICAL_SALE"], ["channel", "PHYSICAL_STORE"], ["fulfillmentStatus", "FULFILLED"], ["paymentStatus", "PAID"]] as const).every(([key, want]) => ownSaleValue(value, key) === want);
}

function isPersistedSalePayment(entry: SalesIdempotencyRecord["outcome"]): boolean {
  const amount = ownSaleValue(entry, "amount"), externalReference = ownSaleValue(entry, "externalReference"), method = ownSaleValue(entry, "method");
  const minorUnits = ownSaleValue(amount, "minorUnits");
  return isSaleText(method) && VALID_PAYMENT_METHODS.has(method) && ownSaleValue(amount, "currency") === V1_OPERATING_CURRENCY
    && isSaleText(minorUnits) && /^[1-9]\d*$/u.test(minorUnits) && (externalReference === null || isSaleText(externalReference));
}

function isOutcome(value: unknown): value is CompletePhysicalSaleOutcome {
  if (!hasSaleOutcomeFields(value)) return false;
  const completedAt = ownSaleValue(value, "completedAt"), items = ownSaleValue(value, "items"), orderId = ownSaleValue(value, "orderId"), payments = ownSaleValue(value, "payments");
  return isSaleText(orderId) && isSaleText(completedAt) && !Number.isNaN(Date.parse(completedAt))
    && Array.isArray(items) && Array.isArray(payments) && payments.every((entry) => isPersistedSalePayment(entry));
}

function parseNonNegativeBigInt(raw: string): bigint {
  if (!isSaleText(raw) || !/^\d+$/u.test(raw)) throw new CompletePhysicalSaleError("INVALID_STATE");
  return BigInt(raw);
}

function mapOutcome(outcome: CompletePhysicalSaleOutcome): CompletePhysicalSaleResult {
  try {
    return {
      orderId: asOrderId(outcome.orderId), channel: outcome.channel, fulfillmentStatus: outcome.fulfillmentStatus,
      paymentStatus: outcome.paymentStatus, totalAmount: Money.fromSnapshot(outcome.totalAmount),
      paidAmount: Money.fromSnapshot(outcome.paidAmount), outstandingAmount: Money.fromSnapshot(outcome.outstandingAmount),
      items: outcome.items.map((item) => ({
        targetType: item.targetType, targetId: item.targetId, name: item.name, sku: item.sku,
        quantity: parseNonNegativeBigInt(item.quantity), selectedPriceTier: item.selectedPriceTier,
        baseUnitPrice: Money.fromSnapshot(item.baseUnitPrice), manualDiscountPerUnit: Money.fromSnapshot(item.manualDiscountPerUnit),
        finalUnitPrice: Money.fromSnapshot(item.finalUnitPrice), lineTotal: Money.fromSnapshot(item.lineTotal),
      })),
      payments: outcome.payments.map((payment) => ({
        method: payment.method, amount: Money.fromSnapshot(payment.amount), externalReference: payment.externalReference,
      })),
      completedAt: new Date(outcome.completedAt),
    };
  } catch {
    throw new CompletePhysicalSaleError("INVALID_STATE");
  }
}

function mapCompletePhysicalSaleError(error: Error): CompletePhysicalSaleError {
  if (error instanceof CompletePhysicalSaleError) return error;
  if (error instanceof TransactionCommitError) return new CompletePhysicalSaleError(COMMIT_ERROR_MAP[error.reason], { cause: error });
  if (error instanceof SalesRepositoryError) return new CompletePhysicalSaleError(SALES_REPOSITORY_ERROR_MAP[error.code], { cause: error });
  if (error instanceof InventoryCommerceWriterError) return new CompletePhysicalSaleError(WRITER_ERROR_MAP[error.code], { cause: error });
  return new CompletePhysicalSaleError("PERSISTENCE_FAILED", { cause: error });
}
