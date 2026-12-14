import { randomUUID } from "node:crypto";

import {
  Capability,
  hasCapability,
} from "../../../organization";
import { CatalogRepositoryError, type CatalogCommerceBundleTarget, type CatalogCommerceProductTarget, type CatalogCommerceReaderFactory } from "../../../catalog";
import { InventoryCommerceWriterError, type InventoryCommerceWriterFactory } from "../../../inventory";
import type { ExecutionContext } from "../../../../shared/primitives/execution-context";
import type { Clock } from "../../../../shared/primitives/clock";
import { systemClock } from "../../../../shared/primitives/clock";
import type { BusinessId, LocationId } from "../../../../shared/primitives/identifiers";
import {
  Money,
  V1_OPERATING_CURRENCY,
} from "../../../../shared/primitives/money";
import type { TransactionContext, TransactionManager } from "../../../../shared/primitives/transaction";
import { isPostgresError } from "../../../../shared/infrastructure/database/postgres-error";
import type { BundleId, ProductId } from "../../../catalog";
import {
  calculateOrderItemSnapshot,
  derivePaymentState,
  multiplyPersistedQuantities,
  requirePhysicalStorePayNow,
  SalesDomainError,
  sumOrderItems,
  type OrderItemSnapshot,
  type PaymentMethod,
  type PriceTier,
} from "../../domain/entities";
import { asOrderId, asOrderItemId, asPaymentId, type OrderId } from "../../domain/identifiers";
import {
  SalesRepositoryError,
  type SalesIdempotencyRecord,
  type SalesRepositoryFactory,
} from "../ports/sales-repository";
import type { SalesExecutionContextProvider } from "../ports/sales-context";

export const COMPLETE_PHYSICAL_SALE_OPERATION_NAMESPACE = "sales.complete-physical-sale" as const;
export const COMPLETE_PHYSICAL_SALE_EVENT_TYPE = "sales.physical_sale_completed.v1" as const;
export const SALES_INTERNAL_OPERATION_MARKER = COMPLETE_PHYSICAL_SALE_OPERATION_NAMESPACE;

const MAX_PERSISTED_QUANTITY = BigInt("9223372036854775807");
const INTERNAL_OPERATION_SETTING = "request.sales_internal_operation";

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
  | "UNAUTHENTICATED"
  | "NOT_AUTHORIZED"
  | "INVALID_QUANTITY"
  | "INVALID_CURRENCY"
  | "EMPTY_SALE"
  | "TARGET_NOT_FOUND"
  | "TARGET_INACTIVE"
  | "PRICE_NOT_CONFIGURED"
  | "PRICE_CHANGED"
  | "MANUAL_DISCOUNT_NOT_AUTHORIZED"
  | "INVALID_MANUAL_DISCOUNT"
  | "INVALID_PAYMENT_METHOD"
  | "PAYMENT_REQUIRED"
  | "INSUFFICIENT_PAYMENT"
  | "OVERPAYMENT_NOT_SUPPORTED"
  | "ZERO_TOTAL_SALE_UNSUPPORTED"
  | "INSUFFICIENT_AVAILABLE"
  | "IDEMPOTENCY_CONFLICT"
  | "INVALID_STATE"
  | "PERSISTENCE_FAILED";

export class CompletePhysicalSaleError extends Error {
  constructor(readonly code: CompletePhysicalSaleErrorCode) {
    super(`CompletePhysicalSale failed: ${code}`);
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
      return await this.transactions.withinActorTransaction(context.actorId, async (transaction) => {
        return this.executeInTransaction(transaction, context, normalized, requestFingerprint);
      });
    } catch (error) {
      if (error instanceof CompletePhysicalSaleError) throw error;
      if (error instanceof SalesRepositoryError) throw mapRepositoryError(error);
      if (error instanceof Error && error.name === "InventoryCommerceWriterError") {
        const code = (error as { readonly code?: string }).code;
        if (code === "NOT_AUTHORIZED") throw new CompletePhysicalSaleError("NOT_AUTHORIZED");
        if (code === "INSUFFICIENT_AVAILABLE") throw new CompletePhysicalSaleError("INSUFFICIENT_AVAILABLE");
        if (code === "VALIDATION_FAILED") throw new CompletePhysicalSaleError("INVALID_STATE");
      }
      throw new CompletePhysicalSaleError("PERSISTENCE_FAILED");
    }
  }

  private async executeInTransaction(
    transaction: TransactionContext,
    context: ExecutionContext,
    command: CompletePhysicalSaleCommand,
    requestFingerprint: string,
  ): Promise<CompletePhysicalSaleResult> {
    const previousMarker = await readOperationMarker(transaction);
    let markerSet = false;
    let transactionAborted = false;
    await transaction.query("select set_config($1, $2, true)", [INTERNAL_OPERATION_SETTING, SALES_INTERNAL_OPERATION_MARKER]);
    markerSet = true;
    try {
      const sales = this.salesRepositories.forTransaction(transaction);
      const claim = await sales.claimIdempotency({
        businessId: context.businessId,
        operationNamespace: COMPLETE_PHYSICAL_SALE_OPERATION_NAMESPACE,
        idempotencyKey: command.idempotencyKey,
        requestFingerprint,
        actorId: context.actorId,
      });
      if (claim.kind === "COMMITTED") {
        return decodeOutcome(claim.record, requestFingerprint);
      }

      const catalog = this.catalogReaders.forTransaction(transaction);
      const resolvedTargets = await resolveTargets(catalog, context.businessId, command.lines);
      let computed: ComputedSale;
      try {
        computed = computeSale(command, resolvedTargets, context);
      } catch (error) {
        if (error instanceof SalesDomainError) throw mapDomainError(error);
        throw error;
      }
      const completedAt = this.clock.now();
      const orderId = asOrderId(randomUUID());
      const itemIds = command.lines.map(() => asOrderItemId(randomUUID()));
      const paymentIds = command.payments.map(() => asPaymentId(randomUUID()));

      await sales.createOrder({
        id: orderId,
        businessId: context.businessId,
        locationId: context.locationId,
        channel: "PHYSICAL_STORE",
        paymentTerms: "PAY_NOW",
        fulfillmentStatus: "FULFILLED",
        totalAmount: computed.totalAmount,
        createdBy: context.actorId,
        createdAt: completedAt,
        fulfilledAt: completedAt,
      });
      await sales.createOrderItems(command.lines.map((line, index) => ({
        id: itemIds[index]!,
        orderId,
        businessId: context.businessId,
        createdAt: completedAt,
        ...computed.itemSnapshots[index]!,
      })));
      await sales.createPayments(command.payments.map((payment, index) => ({
        id: paymentIds[index]!,
        orderId,
        businessId: context.businessId,
        method: payment.method,
        amount: payment.amount,
        externalReference: payment.externalReference ?? null,
        recordedBy: context.actorId,
        recordedAt: completedAt,
      })));

      const inventory = this.inventoryWriters.forTransaction(transaction);
      await inventory.fulfillAvailable({
        executionContext: context,
        demands: computed.demands,
        operationNamespace: COMPLETE_PHYSICAL_SALE_OPERATION_NAMESPACE,
        idempotencyKey: command.idempotencyKey,
      });

      const outcome = createOutcome(orderId, computed, completedAt);
      await sales.appendOutboxEvent({
        id: randomUUID(),
        businessId: context.businessId,
        aggregateType: "ORDER",
        aggregateId: orderId,
        eventType: COMPLETE_PHYSICAL_SALE_EVENT_TYPE,
        payload: {
          orderId,
          businessId: context.businessId,
          locationId: context.locationId,
          channel: "PHYSICAL_STORE",
          totalAmount: computed.totalAmount.toSnapshot(),
          completedAt: completedAt.toISOString(),
        },
        actorId: context.actorId,
        operationNamespace: COMPLETE_PHYSICAL_SALE_OPERATION_NAMESPACE,
        idempotencyKey: command.idempotencyKey,
      });
      await sales.completeIdempotency(claim.recordId, outcome);
      return mapOutcome(outcome);
    } catch (error) {
      if (error instanceof SalesRepositoryError) {
        transactionAborted = error.transactionAborted;
      } else if (error instanceof InventoryCommerceWriterError) {
        transactionAborted = error.transactionAborted;
      } else if (error instanceof CatalogRepositoryError) {
        transactionAborted = error.transactionAborted;
      } else if (!(error instanceof CompletePhysicalSaleError)) {
        // Unknown provider errors may have aborted the transaction; do not
        // issue follow-up SQL against an aborted caller-owned transaction.
        transactionAborted = isPostgresError(error);
      }
      throw error;
    } finally {
      if (markerSet && !transactionAborted) {
        await transaction.query("select set_config($1, $2, true)", [INTERNAL_OPERATION_SETTING, previousMarker ?? ""]);
      }
    }
  }
}

function normalizeCommand(command: CompletePhysicalSaleCommand): CompletePhysicalSaleCommand {
  return {
    idempotencyKey: typeof command.idempotencyKey === "string" ? command.idempotencyKey.trim() : command.idempotencyKey,
    lines: Array.isArray(command.lines)
      ? command.lines.map((line) => ({
        ...line,
        expectedBaseUnitPrice: line.expectedBaseUnitPrice,
        manualDiscountPerUnit: line.manualDiscountPerUnit ?? null,
      }))
      : command.lines,
    payments: Array.isArray(command.payments)
      ? command.payments.map((payment) => ({
        ...payment,
        externalReference: payment.externalReference?.trim() || null,
      }))
      : command.payments,
  };
}

function validateCommand(command: CompletePhysicalSaleCommand): void {
  if (!command || typeof command.idempotencyKey !== "string" || command.idempotencyKey.length === 0) {
    throw new CompletePhysicalSaleError("INVALID_STATE");
  }
  if (!Array.isArray(command.lines) || command.lines.length === 0) {
    throw new CompletePhysicalSaleError("EMPTY_SALE");
  }
  if (!Array.isArray(command.payments) || command.payments.length === 0) {
    throw new CompletePhysicalSaleError("PAYMENT_REQUIRED");
  }
  for (const line of command.lines) {
    if (
      (line.targetType !== "PRODUCT" && line.targetType !== "BUNDLE")
      || typeof line.targetId !== "string"
      || line.targetId.trim().length === 0
      || (line.selectedPriceTier !== "RETAIL" && line.selectedPriceTier !== "TECHNICIAN")
    ) throw new CompletePhysicalSaleError("INVALID_STATE");
    if (typeof line.quantity !== "bigint" || line.quantity <= BigInt(0) || line.quantity > MAX_PERSISTED_QUANTITY) {
      throw new CompletePhysicalSaleError("INVALID_QUANTITY");
    }
    if (line.expectedBaseUnitPrice === null || line.expectedBaseUnitPrice === undefined) {
      throw new CompletePhysicalSaleError("INVALID_STATE");
    }
    validateMoneyInput(line.expectedBaseUnitPrice);
    validateMoneyInput(line.manualDiscountPerUnit);
    if (line.manualDiscountPerUnit?.isNegative()) throw new CompletePhysicalSaleError("INVALID_MANUAL_DISCOUNT");
  }
  for (const payment of command.payments) {
    if (!isPaymentMethod(payment.method)) throw new CompletePhysicalSaleError("INVALID_PAYMENT_METHOD");
    validateMoneyInput(payment.amount);
    if (!payment.amount || payment.amount.isNegative() || payment.amount.isZero()) {
      throw new CompletePhysicalSaleError("PAYMENT_REQUIRED");
    }
  }
}

function validateMoneyInput(value: Money | null | undefined): void {
  if (value === null || value === undefined) return;
  if (!(value instanceof Money) || value.currency !== V1_OPERATING_CURRENCY) {
    throw new CompletePhysicalSaleError("INVALID_CURRENCY");
  }
}

function isPaymentMethod(value: unknown): value is PaymentMethod {
  return value === "CASH" || value === "GCASH" || value === "MAYA" || value === "BANK_TRANSFER" || value === "CARD";
}

function canonicalFingerprint(command: CompletePhysicalSaleCommand, context: ExecutionContext): string {
  return JSON.stringify({
    operationNamespace: COMPLETE_PHYSICAL_SALE_OPERATION_NAMESPACE,
    businessId: context.businessId,
    locationId: context.locationId,
    lines: command.lines.map((line) => ({
      targetType: line.targetType,
      targetId: line.targetId,
      quantity: line.quantity.toString(),
      selectedPriceTier: line.selectedPriceTier,
      expectedBaseUnitPrice: line.expectedBaseUnitPrice.toSnapshot(),
      manualDiscountPerUnit: line.manualDiscountPerUnit?.toSnapshot() ?? null,
    })),
    payments: command.payments.map((payment) => ({
      method: payment.method,
      amount: payment.amount.toSnapshot(),
      externalReference: payment.externalReference ?? null,
    })),
  });
}

async function resolveTargets(
  catalog: ReturnType<CatalogCommerceReaderFactory["forTransaction"]>,
  businessId: BusinessId,
  lines: readonly CompletePhysicalSaleLine[],
): Promise<ReadonlyMap<string, ResolvedSaleTarget>> {
  const bundles = [...new Set(lines.filter((line) => line.targetType === "BUNDLE").map((line) => line.targetId))]
    .sort((left, right) => left.localeCompare(right));
  const products = new Set<string>(lines.filter((line) => line.targetType === "PRODUCT").map((line) => line.targetId));
  const targets = new Map<string, ResolvedSaleTarget>();

  for (const bundleId of bundles) {
    const bundle = await catalog.resolveBundle(businessId, bundleId as BundleId);
    if (!bundle) throw new CompletePhysicalSaleError("TARGET_NOT_FOUND");
    targets.set(targetKey("BUNDLE", bundleId), { target: bundle, cogs: null });
    for (const component of bundle.components) products.add(component.productId);
  }
  for (const productId of [...products].sort((left, right) => left.localeCompare(right))) {
    const product = await catalog.resolveProduct(businessId, productId as ProductId);
    if (!product) throw new CompletePhysicalSaleError("TARGET_NOT_FOUND");
    targets.set(targetKey("PRODUCT", productId), { target: product, cogs: product.currentCost });
  }
  for (const bundleId of bundles) {
    const bundle = targets.get(targetKey("BUNDLE", bundleId))?.target;
    if (!bundle || bundle.targetType !== "BUNDLE") throw new CompletePhysicalSaleError("INVALID_STATE");
    let cogs: Money | null = Money.zero(V1_OPERATING_CURRENCY);
    for (const component of bundle.components) {
      const componentTarget = targets.get(targetKey("PRODUCT", component.productId))?.target;
      if (!componentTarget || componentTarget.targetType !== "PRODUCT") throw new CompletePhysicalSaleError("TARGET_NOT_FOUND");
      if (componentTarget.currentCost === null) {
        cogs = null;
        break;
      }
      cogs = cogs?.plus(componentTarget.currentCost.times(component.requiredQuantity)) ?? null;
    }
    targets.set(targetKey("BUNDLE", bundleId), { target: bundle, cogs });
  }
  return targets;
}

function computeSale(
  command: CompletePhysicalSaleCommand,
  targets: ReadonlyMap<string, ResolvedSaleTarget>,
  context: ExecutionContext,
): ComputedSale {
  const itemSnapshots = command.lines.map((line) => {
    const resolved = targets.get(targetKey(line.targetType, line.targetId));
    if (!resolved) throw new CompletePhysicalSaleError("TARGET_NOT_FOUND");
    const target = resolved.target;
    if (target.targetType !== line.targetType) throw new CompletePhysicalSaleError("TARGET_NOT_FOUND");
    const baseUnitPrice = line.selectedPriceTier === "RETAIL" ? target.currentRetailPrice : target.currentTechnicianPrice;
    if (!baseUnitPrice) throw new CompletePhysicalSaleError("PRICE_NOT_CONFIGURED");
    if (!baseUnitPrice.equals(line.expectedBaseUnitPrice)) {
      throw new CompletePhysicalSaleError("PRICE_CHANGED");
    }
    const discount = line.manualDiscountPerUnit ?? Money.zero(V1_OPERATING_CURRENCY);
    if (!discount.isZero() && !hasCapability(context.role, Capability.APPLY_MANUAL_DISCOUNT)) {
      throw new CompletePhysicalSaleError("MANUAL_DISCOUNT_NOT_AUTHORIZED");
    }
    try {
      return calculateOrderItemSnapshot({
        targetType: line.targetType,
        targetId: line.targetId,
        nameSnapshot: target.name,
        skuSnapshot: target.sku,
        quantity: line.quantity,
        selectedPriceTier: line.selectedPriceTier,
        baseUnitPrice,
        manualDiscountPerUnit: discount,
        unitCostSnapshot: resolved.cogs,
        bundleComponentsSnapshot: target.targetType === "BUNDLE"
          ? target.components.map((component) => ({
            productId: component.productId,
            requiredQuantity: component.requiredQuantity,
          }))
          : null,
      });
    } catch (error) {
      if (error instanceof Error && error.name === "SalesDomainError") {
        const code = (error as unknown as { readonly code: string }).code;
        if (code === "INVALID_MANUAL_DISCOUNT") throw new CompletePhysicalSaleError("INVALID_MANUAL_DISCOUNT");
        if (code === "INVALID_QUANTITY") throw new CompletePhysicalSaleError("INVALID_QUANTITY");
        if (code === "INVALID_CURRENCY") throw new CompletePhysicalSaleError("INVALID_CURRENCY");
      }
      throw error;
    }
  });
  const totalAmount = sumOrderItems(itemSnapshots);
  requirePhysicalStorePayNow("PHYSICAL_STORE", "PAY_NOW", totalAmount);
  const payments = command.payments;
  const paymentState = derivePaymentState(totalAmount, payments.map((payment) => ({
    ...payment,
    externalReference: payment.externalReference ?? null,
  })));
  if (paymentState.paidAmount.compare(totalAmount) < 0) throw new CompletePhysicalSaleError("INSUFFICIENT_PAYMENT");
  if (paymentState.paidAmount.compare(totalAmount) > 0) throw new CompletePhysicalSaleError("OVERPAYMENT_NOT_SUPPORTED");

  const demandMap = new Map<ProductId, bigint>();
  for (const line of command.lines) {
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
  return {
    itemSnapshots,
    totalAmount,
    payments,
    paymentState,
    demands: [...demandMap.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([productId, quantity]) => ({ productId, quantity })),
  };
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
    kind: "COMPLETE_PHYSICAL_SALE",
    orderId,
    channel: "PHYSICAL_STORE",
    fulfillmentStatus: "FULFILLED",
    paymentStatus: "PAID",
    totalAmount: computed.totalAmount.toSnapshot(),
    paidAmount: computed.paymentState.paidAmount.toSnapshot(),
    outstandingAmount: computed.paymentState.outstandingAmount.toSnapshot(),
    items: computed.itemSnapshots.map((item) => ({
      targetType: item.targetType,
      targetId: item.targetId,
      name: item.nameSnapshot,
      sku: item.skuSnapshot,
      quantity: item.quantity.toString(),
      selectedPriceTier: item.selectedPriceTier!,
      baseUnitPrice: item.baseUnitPrice.toSnapshot(),
      manualDiscountPerUnit: item.manualDiscountPerUnit.toSnapshot(),
      finalUnitPrice: item.finalUnitPrice.toSnapshot(),
      lineTotal: item.lineTotal.toSnapshot(),
    })),
    payments: computed.payments.map((payment) => ({
      method: payment.method,
      amount: payment.amount.toSnapshot(),
      externalReference: payment.externalReference ?? null,
    })),
    completedAt: completedAt.toISOString(),
  };
}

function decodeOutcome(record: SalesIdempotencyRecord, requestFingerprint: string): CompletePhysicalSaleResult {
  if (record.requestFingerprint !== requestFingerprint) throw new CompletePhysicalSaleError("IDEMPOTENCY_CONFLICT");
  if (!isOutcome(record.outcome)) throw new CompletePhysicalSaleError("INVALID_STATE");
  return mapOutcome(record.outcome);
}

function isOutcome(value: unknown): value is CompletePhysicalSaleOutcome {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<CompletePhysicalSaleOutcome>;
  return candidate.kind === "COMPLETE_PHYSICAL_SALE"
    && candidate.channel === "PHYSICAL_STORE"
    && candidate.fulfillmentStatus === "FULFILLED"
    && candidate.paymentStatus === "PAID"
    && typeof candidate.orderId === "string"
    && typeof candidate.completedAt === "string"
    && Array.isArray(candidate.items)
    && Array.isArray(candidate.payments);
}

function mapOutcome(outcome: CompletePhysicalSaleOutcome): CompletePhysicalSaleResult {
  try {
    return {
      orderId: asOrderId(outcome.orderId),
      channel: outcome.channel,
      fulfillmentStatus: outcome.fulfillmentStatus,
      paymentStatus: outcome.paymentStatus,
      totalAmount: Money.fromSnapshot(outcome.totalAmount),
      paidAmount: Money.fromSnapshot(outcome.paidAmount),
      outstandingAmount: Money.fromSnapshot(outcome.outstandingAmount),
      items: outcome.items.map((item) => ({
        targetType: item.targetType,
        targetId: item.targetId,
        name: item.name,
        sku: item.sku,
        quantity: BigInt(item.quantity),
        selectedPriceTier: item.selectedPriceTier,
        baseUnitPrice: Money.fromSnapshot(item.baseUnitPrice),
        manualDiscountPerUnit: Money.fromSnapshot(item.manualDiscountPerUnit),
        finalUnitPrice: Money.fromSnapshot(item.finalUnitPrice),
        lineTotal: Money.fromSnapshot(item.lineTotal),
      })),
      payments: outcome.payments.map((payment) => ({
        method: payment.method,
        amount: Money.fromSnapshot(payment.amount),
        externalReference: payment.externalReference,
      })),
      completedAt: new Date(outcome.completedAt),
    };
  } catch {
    throw new CompletePhysicalSaleError("INVALID_STATE");
  }
}

async function readOperationMarker(transaction: TransactionContext): Promise<string | null> {
  const rows = await transaction.query("select current_setting($1, true) as value", [INTERNAL_OPERATION_SETTING]);
  const value = rows[0]?.value;
  return typeof value === "string" && value.length > 0 ? value : null;
}

function mapRepositoryError(error: SalesRepositoryError): CompletePhysicalSaleError {
  if (error.code === "IDEMPOTENCY_CONFLICT") return new CompletePhysicalSaleError("IDEMPOTENCY_CONFLICT");
  if (error.code === "NOT_AUTHORIZED") return new CompletePhysicalSaleError("NOT_AUTHORIZED");
  if (error.code === "INVALID_STATE") return new CompletePhysicalSaleError("INVALID_STATE");
  return new CompletePhysicalSaleError("PERSISTENCE_FAILED");
}

function mapDomainError(error: SalesDomainError): CompletePhysicalSaleError {
  if (error.code === "INVALID_CURRENCY") return new CompletePhysicalSaleError("INVALID_CURRENCY");
  if (error.code === "INVALID_QUANTITY") return new CompletePhysicalSaleError("INVALID_QUANTITY");
  if (error.code === "INVALID_MANUAL_DISCOUNT") return new CompletePhysicalSaleError("INVALID_MANUAL_DISCOUNT");
  if (error.code === "INVALID_PAYMENT") return new CompletePhysicalSaleError("PAYMENT_REQUIRED");
  if (error.code === "OVERPAYMENT_NOT_SUPPORTED") return new CompletePhysicalSaleError("OVERPAYMENT_NOT_SUPPORTED");
  if (error.code === "ZERO_TOTAL_SALE_UNSUPPORTED") return new CompletePhysicalSaleError("ZERO_TOTAL_SALE_UNSUPPORTED");
  return new CompletePhysicalSaleError("INVALID_STATE");
}
