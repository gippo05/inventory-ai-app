import { randomUUID } from "node:crypto";

import { Capability, hasCapability } from "../../../organization";
import {
  asBundleId,
  asProductId,
  CatalogRepositoryError,
  type BundleId,
  type CatalogCommerceBundleTarget,
  type CatalogCommerceProductTarget,
  type CatalogCommerceReaderFactory,
  type CatalogRepositoryErrorCode,
  type ProductId,
} from "../../../catalog";
import {
  WholesaleInventoryCommerceWriterError,
  WHOLESALE_RESERVATION_SOURCE_NAMESPACE,
  type WholesaleInventoryCommerceWriterErrorCode,
  type WholesaleInventoryCommerceWriterFactory,
  type WholesaleReservationDemand,
} from "../../../inventory";
import type { ExecutionContext } from "../../../../shared/primitives/execution-context";
import { systemClock, type Clock } from "../../../../shared/primitives/clock";
import type { BusinessId } from "../../../../shared/primitives/identifiers";
import { Money, V1_OPERATING_CURRENCY } from "../../../../shared/primitives/money";
import {
  TransactionCommitError,
  type TransactionCommitErrorReason,
  type TransactionContext,
  type TransactionManager,
} from "../../../../shared/primitives/transaction";
import {
  calculateOrderItemSnapshot,
  derivePaymentState,
  SalesDomainError,
  sumOrderItems,
  type BundleComponentSnapshot,
  type OrderItemSnapshot,
  type PaymentMethod,
  type PaymentRecord,
  type SalesDomainErrorCode,
} from "../../domain/entities";
import { asOrderId, asOrderItemId, asPaymentId, type OrderId, type OrderItemId, type PaymentId } from "../../domain/identifiers";
import {
  SalesRepositoryError,
  type SalesIdempotencyRecord,
  type SalesRepositoryErrorCode,
  type SalesRepositoryFactory,
} from "../ports/sales-repository";
import type { SalesExecutionContextProvider } from "../ports/sales-context";

export const CREATE_WHOLESALE_ORDER_OPERATION_NAMESPACE = "sales.create-wholesale-order" as const;
export const WHOLESALE_ORDER_RESERVED_EVENT_TYPE = "sales.wholesale_order_reserved.v1" as const;

const MAX_PERSISTED_QUANTITY = BigInt("9223372036854775807");
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const VALID_PAYMENT_TERMS = new Set<string>(["PAY_NOW", "COD", "CREDIT_AR"]);
const VALID_TARGET_TYPES = new Set<string>(["PRODUCT", "BUNDLE"]);
const VALID_PAYMENT_METHODS = new Set<string>(["CASH", "GCASH", "MAYA", "BANK_TRANSFER", "CARD"]);
const VALID_PAYMENT_STATUSES = new Set<string>(["UNPAID", "PARTIALLY_PAID", "PAID"]);

export interface CreateWholesaleOrderLine {
  readonly targetType: "PRODUCT" | "BUNDLE";
  readonly targetId: ProductId | BundleId;
  readonly quantity: bigint;
  readonly negotiatedBaseUnitPrice: Money;
  readonly manualDiscountPerUnit?: Money | null;
}

export interface CreateWholesaleOrderPayment {
  readonly method: PaymentMethod;
  readonly amount: Money;
  readonly externalReference?: string | null;
}

export interface CreateWholesaleOrderCommand {
  readonly idempotencyKey: string;
  readonly paymentTerms: "PAY_NOW" | "COD" | "CREDIT_AR";
  readonly lines: readonly CreateWholesaleOrderLine[];
  readonly payments?: readonly CreateWholesaleOrderPayment[];
}

interface NormalizedCreateWholesaleOrderCommand {
  readonly idempotencyKey: string;
  readonly paymentTerms: CreateWholesaleOrderCommand["paymentTerms"];
  readonly lines: readonly CreateWholesaleOrderLine[];
  readonly payments: readonly CreateWholesaleOrderPayment[];
}

export interface CreateWholesaleOrderItemResult {
  readonly targetType: "PRODUCT" | "BUNDLE";
  readonly targetId: string;
  readonly name: string;
  readonly sku: string;
  readonly quantity: bigint;
  readonly selectedPriceTier: null;
  readonly baseUnitPrice: Money;
  readonly manualDiscountPerUnit: Money;
  readonly finalUnitPrice: Money;
  readonly lineTotal: Money;
  readonly bundleComponentsSnapshot: readonly BundleComponentSnapshot[] | null;
}

export interface CreateWholesaleOrderPaymentResult {
  readonly method: PaymentMethod;
  readonly amount: Money;
  readonly externalReference: string | null;
}

export interface CreateWholesaleOrderResult {
  readonly orderId: OrderId;
  readonly channel: "WHOLESALE";
  readonly fulfillmentStatus: "RESERVED";
  readonly paymentTerms: "PAY_NOW" | "COD" | "CREDIT_AR";
  readonly totalAmount: Money;
  readonly paidAmount: Money;
  readonly outstandingAmount: Money;
  readonly paymentStatus: "UNPAID" | "PARTIALLY_PAID" | "PAID";
  readonly items: readonly CreateWholesaleOrderItemResult[];
  readonly payments: readonly CreateWholesaleOrderPaymentResult[];
  readonly createdAt: Date;
}

export type CreateWholesaleOrderErrorCode =
  | "UNAUTHENTICATED"
  | "NOT_AUTHORIZED"
  | "EMPTY_ORDER"
  | "INVALID_QUANTITY"
  | "INVALID_CURRENCY"
  | "INVALID_NEGOTIATED_PRICE"
  | "INVALID_MANUAL_DISCOUNT"
  | "INVALID_PAYMENT_TERMS"
  | "INVALID_PAYMENT_METHOD"
  | "INSUFFICIENT_PAYMENT"
  | "OVERPAYMENT_NOT_SUPPORTED"
  | "TARGET_NOT_FOUND"
  | "TARGET_INACTIVE"
  | "INSUFFICIENT_AVAILABLE"
  | "IDEMPOTENCY_CONFLICT"
  | "INVALID_STATE"
  | "PERSISTENCE_FAILED";

export class CreateWholesaleOrderError extends Error {
  constructor(
    readonly code: CreateWholesaleOrderErrorCode,
    options?: { readonly cause?: unknown },
  ) {
    super(`CreateWholesaleOrder failed: ${code}`, options);
    this.name = "CreateWholesaleOrderError";
  }
}

interface ResolvedWholesaleTarget {
  readonly target: CatalogCommerceProductTarget | CatalogCommerceBundleTarget;
  readonly cogs: Money | null;
}

interface ComputedWholesaleOrder {
  readonly itemSnapshots: readonly OrderItemSnapshot[];
  readonly totalAmount: Money;
  readonly payments: readonly CreateWholesaleOrderPayment[];
  readonly paymentState: ReturnType<typeof derivePaymentState>;
}

interface CreateWholesaleOrderOutcome {
  readonly kind: "CREATE_WHOLESALE_ORDER";
  readonly orderId: string;
  readonly channel: "WHOLESALE";
  readonly fulfillmentStatus: "RESERVED";
  readonly paymentTerms: CreateWholesaleOrderCommand["paymentTerms"];
  readonly totalAmount: ReturnType<Money["toSnapshot"]>;
  readonly paidAmount: ReturnType<Money["toSnapshot"]>;
  readonly outstandingAmount: ReturnType<Money["toSnapshot"]>;
  readonly paymentStatus: "UNPAID" | "PARTIALLY_PAID" | "PAID";
  readonly items: readonly {
    readonly targetType: "PRODUCT" | "BUNDLE";
    readonly targetId: string;
    readonly name: string;
    readonly sku: string;
    readonly quantity: string;
    readonly selectedPriceTier: null;
    readonly baseUnitPrice: ReturnType<Money["toSnapshot"]>;
    readonly manualDiscountPerUnit: ReturnType<Money["toSnapshot"]>;
    readonly finalUnitPrice: ReturnType<Money["toSnapshot"]>;
    readonly lineTotal: ReturnType<Money["toSnapshot"]>;
    readonly bundleComponentsSnapshot: readonly { readonly productId: string; readonly requiredQuantity: string }[] | null;
  }[];
  readonly payments: readonly {
    readonly method: PaymentMethod;
    readonly amount: ReturnType<Money["toSnapshot"]>;
    readonly externalReference: string | null;
  }[];
  readonly createdAt: string;
}

const COMMIT_ERROR_MAP = {
  NOT_AUTHORIZED: "NOT_AUTHORIZED",
  INVALID_STATE: "INVALID_STATE",
  CONFLICT: "PERSISTENCE_FAILED",
  PERSISTENCE_FAILED: "PERSISTENCE_FAILED",
} as const satisfies Record<TransactionCommitErrorReason, CreateWholesaleOrderErrorCode>;

const SALES_REPOSITORY_ERROR_MAP = {
  IDEMPOTENCY_CONFLICT: "IDEMPOTENCY_CONFLICT",
  NOT_AUTHORIZED: "NOT_AUTHORIZED",
  INVALID_STATE: "INVALID_STATE",
  PERSISTENCE_FAILED: "PERSISTENCE_FAILED",
} as const satisfies Record<SalesRepositoryErrorCode, CreateWholesaleOrderErrorCode>;

const CATALOG_REPOSITORY_ERROR_MAP = {
  NOT_AUTHORIZED: "NOT_AUTHORIZED",
  CONFLICT: "PERSISTENCE_FAILED",
  INVALID_REFERENCE: "TARGET_NOT_FOUND",
  INVALID_STATE: "PERSISTENCE_FAILED",
  PERSISTENCE_FAILED: "PERSISTENCE_FAILED",
} as const satisfies Record<CatalogRepositoryErrorCode, CreateWholesaleOrderErrorCode>;

const WRITER_ERROR_MAP = {
  NOT_AUTHORIZED: "NOT_AUTHORIZED",
  VALIDATION_FAILED: "INVALID_STATE",
  INSUFFICIENT_AVAILABLE: "INSUFFICIENT_AVAILABLE",
  INVALID_STATE: "INVALID_STATE",
  PERSISTENCE_FAILED: "PERSISTENCE_FAILED",
} as const satisfies Record<WholesaleInventoryCommerceWriterErrorCode, CreateWholesaleOrderErrorCode>;

const SALES_DOMAIN_ERROR_MAP = {
  INVALID_CURRENCY: "INVALID_CURRENCY",
  INVALID_QUANTITY: "INVALID_QUANTITY",
  INVALID_MANUAL_DISCOUNT: "INVALID_MANUAL_DISCOUNT",
  INVALID_PAYMENT: "INVALID_STATE",
  OVERPAYMENT_NOT_SUPPORTED: "OVERPAYMENT_NOT_SUPPORTED",
  ZERO_TOTAL_SALE_UNSUPPORTED: "INVALID_STATE",
  INVALID_ORDER_STATE: "INVALID_STATE",
} as const satisfies Record<SalesDomainErrorCode, CreateWholesaleOrderErrorCode>;

export class CreateWholesaleOrder {
  constructor(
    private readonly contexts: SalesExecutionContextProvider,
    private readonly transactions: TransactionManager,
    private readonly salesRepositories: SalesRepositoryFactory,
    private readonly catalogReaders: CatalogCommerceReaderFactory,
    private readonly inventoryWriters: WholesaleInventoryCommerceWriterFactory,
    private readonly clock: Clock = systemClock,
  ) {}

  async execute(command: CreateWholesaleOrderCommand): Promise<CreateWholesaleOrderResult> {
    const context = await this.contexts.getExecutionContext();
    if (!context) throw new CreateWholesaleOrderError("UNAUTHENTICATED");
    if (!hasCapability(context.role, Capability.MANAGE_WHOLESALE)) {
      throw new CreateWholesaleOrderError("NOT_AUTHORIZED");
    }

    const normalized = normalizeCommand(command);
    validateCommand(normalized);
    const requestFingerprint = canonicalFingerprint(normalized, context);

    try {
      return await this.transactions.withinActorTransaction(context.actorId, (transaction) =>
        transaction.withOperationScope(CREATE_WHOLESALE_ORDER_OPERATION_NAMESPACE, (scopedTransaction) =>
          this.executeScoped(scopedTransaction, context, normalized, requestFingerprint),
        ),
      );
    } catch (error) {
      if (!(error instanceof Error)) throw new CreateWholesaleOrderError("PERSISTENCE_FAILED", { cause: error });
      throw mapCreateWholesaleOrderError(error);
    }
  }

  private async executeScoped(
    scopedTransaction: TransactionContext,
    context: ExecutionContext,
    command: NormalizedCreateWholesaleOrderCommand,
    requestFingerprint: string,
  ): Promise<CreateWholesaleOrderResult> {
    const sales = this.salesRepositories.forTransaction(scopedTransaction);
    const claim = await sales.claimIdempotency({
      businessId: context.businessId,
      operationNamespace: CREATE_WHOLESALE_ORDER_OPERATION_NAMESPACE,
      idempotencyKey: command.idempotencyKey,
      requestFingerprint,
      actorId: context.actorId,
    });
    if (claim.kind === "COMMITTED") return decodeOutcome(claim.record, requestFingerprint);

    const catalog = this.catalogReaders.forTransaction(scopedTransaction);
    const targets = await resolveTargets(catalog, context.businessId, command.lines);
    const computed = computeWholesaleOrder(command, targets, context);
    const orderId = asOrderId(randomUUID());
    const createdAt = this.clock.now();
    const itemIds = command.lines.map(() => asOrderItemId(randomUUID()));
    const paymentIds = command.payments.map(() => asPaymentId(randomUUID()));

    const demands = buildReservationDemands(command.lines, itemIds, targets);
    await this.inventoryWriters.forTransaction(scopedTransaction).reserveWholesale({
      executionContext: context,
      sourceNamespace: WHOLESALE_RESERVATION_SOURCE_NAMESPACE,
      sourceReference: orderId,
      demands,
    });

    await persistWholesaleRecords(sales, context, command, computed, orderId, itemIds, paymentIds, createdAt);
    const outcome = createOutcome(orderId, command.paymentTerms, computed, createdAt);
    await appendWholesaleReservedOutboxEvent(sales, context, command, computed, orderId, createdAt);
    await sales.completeIdempotency(claim.recordId, outcome);
    return mapOutcome(outcome);
  }
}

async function persistWholesaleRecords(
  sales: ReturnType<SalesRepositoryFactory["forTransaction"]>,
  context: ExecutionContext,
  command: NormalizedCreateWholesaleOrderCommand,
  computed: ComputedWholesaleOrder,
  orderId: OrderId,
  itemIds: readonly OrderItemId[],
  paymentIds: readonly PaymentId[],
  createdAt: Date,
): Promise<void> {
  await sales.createOrder({
    id: orderId, businessId: context.businessId, locationId: context.locationId,
    channel: "WHOLESALE", paymentTerms: command.paymentTerms, fulfillmentStatus: "RESERVED",
    totalAmount: computed.totalAmount, createdBy: context.actorId, createdAt, fulfilledAt: null,
  });
  await sales.createOrderItems(command.lines.map((_line, index) => ({
    id: itemIds[index]!, orderId, businessId: context.businessId, createdAt, ...computed.itemSnapshots[index]!,
  })));
  if (command.payments.length > 0) {
    await sales.createPayments(command.payments.map((payment, index) => ({
      id: paymentIds[index]!, orderId, businessId: context.businessId, method: payment.method,
      amount: payment.amount, externalReference: payment.externalReference ?? null,
      recordedBy: context.actorId, recordedAt: createdAt,
    })));
  }
}

function appendWholesaleReservedOutboxEvent(
  sales: ReturnType<SalesRepositoryFactory["forTransaction"]>,
  context: ExecutionContext,
  command: NormalizedCreateWholesaleOrderCommand,
  computed: ComputedWholesaleOrder,
  orderId: OrderId,
  createdAt: Date,
): Promise<void> {
  return sales.appendOutboxEvent({
    id: randomUUID(),
    businessId: context.businessId,
    aggregateType: "ORDER",
    aggregateId: orderId,
    eventType: WHOLESALE_ORDER_RESERVED_EVENT_TYPE,
    payload: {
      orderId, businessId: context.businessId, locationId: context.locationId,
      channel: "WHOLESALE", paymentTerms: command.paymentTerms, fulfillmentStatus: "RESERVED",
      totalAmount: computed.totalAmount.toSnapshot(), paidAmount: computed.paymentState.paidAmount.toSnapshot(),
      outstandingAmount: computed.paymentState.outstandingAmount.toSnapshot(),
      paymentStatus: computed.paymentState.paymentStatus, createdAt: createdAt.toISOString(),
    },
    actorId: context.actorId,
    operationNamespace: CREATE_WHOLESALE_ORDER_OPERATION_NAMESPACE,
    idempotencyKey: command.idempotencyKey,
  });
}

function trimIfText(value: string): string {
  return isWholesaleText(value) ? value.trim() : value;
}

function normalizeOptionalRef(value: string | null | undefined): string | null {
  return isWholesaleText(value) ? value.trim() || null : value ?? null;
}

function normalizeCommand(command: CreateWholesaleOrderCommand): NormalizedCreateWholesaleOrderCommand {
  return {
    idempotencyKey: trimIfText(command?.idempotencyKey),
    paymentTerms: command?.paymentTerms,
    lines: Array.isArray(command?.lines)
      ? command.lines.map((line) => ({
        ...line,
        targetId: trimIfText(line.targetId),
        manualDiscountPerUnit: line.manualDiscountPerUnit ?? null,
      }))
      : command?.lines,
    payments: Array.isArray(command?.payments)
      ? command.payments.map((payment) => ({
        ...payment,
        externalReference: normalizeOptionalRef(payment.externalReference),
      }))
      : [],
  };
}

function isNonEmptyString(value: string | undefined): boolean {
  return typeof value === "string" && value.length > 0;
}

function validateCurrency(value: Money): void {
  if (!(value instanceof Money) || value.currency !== V1_OPERATING_CURRENCY) {
    throw new CreateWholesaleOrderError("INVALID_CURRENCY");
  }
}

function validateWholesaleLine(line: CreateWholesaleOrderLine): void {
  if (!VALID_TARGET_TYPES.has(line.targetType) || !isNonEmptyString(line.targetId) || !UUID_PATTERN.test(line.targetId)) {
    throw new CreateWholesaleOrderError("TARGET_NOT_FOUND");
  }
  if (typeof line.quantity !== "bigint" || line.quantity <= BigInt(0) || line.quantity > MAX_PERSISTED_QUANTITY) {
    throw new CreateWholesaleOrderError("INVALID_QUANTITY");
  }
  validateCurrency(line.negotiatedBaseUnitPrice);
  if (line.negotiatedBaseUnitPrice.isNegative()) throw new CreateWholesaleOrderError("INVALID_NEGOTIATED_PRICE");
  if (line.manualDiscountPerUnit === null || line.manualDiscountPerUnit === undefined) return;
  validateCurrency(line.manualDiscountPerUnit);
  if (line.manualDiscountPerUnit.isNegative() || line.manualDiscountPerUnit.compare(line.negotiatedBaseUnitPrice) > 0) {
    throw new CreateWholesaleOrderError("INVALID_MANUAL_DISCOUNT");
  }
}

function validateWholesalePayment(payment: CreateWholesaleOrderPayment): void {
  if (!VALID_PAYMENT_METHODS.has(payment.method)) throw new CreateWholesaleOrderError("INVALID_PAYMENT_METHOD");
  validateCurrency(payment.amount);
  if (payment.amount.isNegative() || payment.amount.isZero()) throw new CreateWholesaleOrderError("INVALID_STATE");
  if (payment.externalReference !== null && payment.externalReference !== undefined && typeof payment.externalReference !== "string") {
    throw new CreateWholesaleOrderError("INVALID_STATE");
  }
}

function validateCommand(command: NormalizedCreateWholesaleOrderCommand): void {
  if (!isNonEmptyString(command.idempotencyKey)) throw new CreateWholesaleOrderError("INVALID_STATE");
  if (!VALID_PAYMENT_TERMS.has(command.paymentTerms)) throw new CreateWholesaleOrderError("INVALID_PAYMENT_TERMS");
  if (!Array.isArray(command.lines) || command.lines.length === 0) throw new CreateWholesaleOrderError("EMPTY_ORDER");
  for (const line of command.lines) validateWholesaleLine(line);
  for (const payment of command.payments) validateWholesalePayment(payment);
}

function canonicalFingerprint(command: NormalizedCreateWholesaleOrderCommand, context: ExecutionContext): string {
  return JSON.stringify({
    operationNamespace: CREATE_WHOLESALE_ORDER_OPERATION_NAMESPACE,
    businessId: context.businessId,
    locationId: context.locationId,
    paymentTerms: command.paymentTerms,
    lines: command.lines.map((line) => ({
      targetType: line.targetType,
      targetId: line.targetId,
      quantity: line.quantity.toString(),
      negotiatedBaseUnitPrice: line.negotiatedBaseUnitPrice.toSnapshot(),
      manualDiscountPerUnit: line.manualDiscountPerUnit?.toSnapshot() ?? null,
    })),
    payments: command.payments.map((payment) => ({
      method: payment.method,
      amount: payment.amount.toSnapshot(),
      externalReference: payment.externalReference ?? null,
    })),
  });
}

function collectTargetIds(lines: readonly CreateWholesaleOrderLine[]) {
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
  targets: ReadonlyMap<string, ResolvedWholesaleTarget>,
): Money | null {
  let cogs = Money.zero(V1_OPERATING_CURRENCY);
  for (const component of bundle.components) {
    const product = targets.get(targetKey("PRODUCT", component.productId))?.target;
    if (!product || product.targetType !== "PRODUCT") throw new CreateWholesaleOrderError("TARGET_NOT_FOUND");
    if (product.currentCost === null) return null;
    cogs = cogs.plus(product.currentCost.times(component.requiredQuantity));
  }
  return cogs;
}

async function resolveTargets(
  catalog: ReturnType<CatalogCommerceReaderFactory["forTransaction"]>,
  businessId: BusinessId,
  lines: readonly CreateWholesaleOrderLine[],
): Promise<ReadonlyMap<string, ResolvedWholesaleTarget>> {
  const { bundles, products } = collectTargetIds(lines);
  const targets = new Map<string, ResolvedWholesaleTarget>();

  for (const bundleId of bundles) {
    const bundle = await catalog.resolveBundle(businessId, asBundleId(bundleId));
    if (!bundle) throw new CreateWholesaleOrderError("TARGET_NOT_FOUND");
    targets.set(targetKey("BUNDLE", bundleId), { target: bundle, cogs: null });
    for (const component of bundle.components) products.add(component.productId);
  }
  for (const productId of [...products].toSorted((left, right) => left.localeCompare(right))) {
    const product = await catalog.resolveProduct(businessId, asProductId(productId));
    if (!product) throw new CreateWholesaleOrderError("TARGET_NOT_FOUND");
    targets.set(targetKey("PRODUCT", productId), { target: product, cogs: product.currentCost });
  }
  for (const bundleId of bundles) {
    const bundle = targets.get(targetKey("BUNDLE", bundleId))?.target;
    if (!bundle || bundle.targetType !== "BUNDLE") throw new CreateWholesaleOrderError("INVALID_STATE");
    targets.set(targetKey("BUNDLE", bundleId), { target: bundle, cogs: computeBundleCogs(bundle, targets) });
  }
  return targets;
}

function buildWholesaleItemSnapshot(
  line: CreateWholesaleOrderLine,
  targets: ReadonlyMap<string, ResolvedWholesaleTarget>,
  context: ExecutionContext,
): OrderItemSnapshot {
  const resolved = targets.get(targetKey(line.targetType, line.targetId));
  if (!resolved || resolved.target.targetType !== line.targetType) throw new CreateWholesaleOrderError("TARGET_NOT_FOUND");
  if (line.manualDiscountPerUnit && !line.manualDiscountPerUnit.isZero()
    && !hasCapability(context.role, Capability.APPLY_MANUAL_DISCOUNT)) {
    throw new CreateWholesaleOrderError("NOT_AUTHORIZED");
  }
  const bundleComponentsSnapshot = resolved.target.targetType === "BUNDLE"
    ? resolved.target.components.map((component) => ({ productId: component.productId, requiredQuantity: component.requiredQuantity }))
    : null;
  return calculateOrderItemSnapshot({
    targetType: line.targetType, targetId: line.targetId, nameSnapshot: resolved.target.name, skuSnapshot: resolved.target.sku,
    quantity: line.quantity, selectedPriceTier: null, baseUnitPrice: line.negotiatedBaseUnitPrice,
    manualDiscountPerUnit: line.manualDiscountPerUnit, unitCostSnapshot: resolved.cogs, bundleComponentsSnapshot,
  });
}

function computeWholesaleOrder(
  command: NormalizedCreateWholesaleOrderCommand,
  targets: ReadonlyMap<string, ResolvedWholesaleTarget>,
  context: ExecutionContext,
): ComputedWholesaleOrder {
  const itemSnapshots = command.lines.map((line) => buildWholesaleItemSnapshot(line, targets, context));
  const totalAmount = sumOrderItems(itemSnapshots);
  const paymentState = derivePaymentState(totalAmount, command.payments.map((payment) => toPaymentRecord(payment)));
  if (command.paymentTerms === "PAY_NOW" && paymentState.paidAmount.compare(totalAmount) < 0) {
    throw new CreateWholesaleOrderError("INSUFFICIENT_PAYMENT");
  }
  return { itemSnapshots, totalAmount, payments: command.payments, paymentState };
}

function buildReservationDemands(
  lines: readonly CreateWholesaleOrderLine[],
  itemIds: readonly { toString(): string }[],
  targets: ReadonlyMap<string, ResolvedWholesaleTarget>,
): readonly WholesaleReservationDemand[] {
  const demands: WholesaleReservationDemand[] = [];
  lines.forEach((line, index) => {
    const target = targets.get(targetKey(line.targetType, line.targetId))?.target;
    if (!target) throw new CreateWholesaleOrderError("TARGET_NOT_FOUND");
    const sourceLineReference = itemIds[index]!.toString();
    if (target.targetType === "PRODUCT") {
      demands.push({ productId: target.productId, quantity: line.quantity, sourceLineReference });
      return;
    }
    for (const component of target.components) {
      const quantity = line.quantity * component.requiredQuantity;
      if (quantity <= BigInt(0) || quantity > MAX_PERSISTED_QUANTITY) {
        throw new CreateWholesaleOrderError("INVALID_QUANTITY");
      }
      demands.push({
        productId: component.productId,
        quantity,
        sourceLineReference: `${sourceLineReference}:component:${component.productId}`,
      });
    }
  });
  return demands;
}

function targetKey(targetType: CreateWholesaleOrderLine["targetType"], targetId: string): string {
  return `${targetType}:${targetId}`;
}

function toPaymentRecord(payment: CreateWholesaleOrderPayment): PaymentRecord {
  return { method: payment.method, amount: payment.amount, externalReference: payment.externalReference ?? null };
}

function createOutcome(
  orderId: OrderId,
  paymentTerms: NormalizedCreateWholesaleOrderCommand["paymentTerms"],
  computed: ComputedWholesaleOrder,
  createdAt: Date,
): CreateWholesaleOrderOutcome {
  return {
    kind: "CREATE_WHOLESALE_ORDER", orderId, channel: "WHOLESALE", fulfillmentStatus: "RESERVED", paymentTerms,
    totalAmount: computed.totalAmount.toSnapshot(), paidAmount: computed.paymentState.paidAmount.toSnapshot(),
    outstandingAmount: computed.paymentState.outstandingAmount.toSnapshot(), paymentStatus: computed.paymentState.paymentStatus,
    items: computed.itemSnapshots.map((item) => ({
      targetType: item.targetType, targetId: item.targetId, name: item.nameSnapshot, sku: item.skuSnapshot,
      quantity: item.quantity.toString(), selectedPriceTier: null, baseUnitPrice: item.baseUnitPrice.toSnapshot(),
      manualDiscountPerUnit: item.manualDiscountPerUnit.toSnapshot(), finalUnitPrice: item.finalUnitPrice.toSnapshot(),
      lineTotal: item.lineTotal.toSnapshot(),
      bundleComponentsSnapshot: item.bundleComponentsSnapshot?.map((component) => ({
        productId: component.productId, requiredQuantity: component.requiredQuantity.toString(),
      })) ?? null,
    })),
    payments: computed.payments.map((payment) => ({
      method: payment.method, amount: payment.amount.toSnapshot(), externalReference: payment.externalReference ?? null,
    })),
    createdAt: createdAt.toISOString(),
  };
}

function decodeOutcome(record: SalesIdempotencyRecord, requestFingerprint: string): CreateWholesaleOrderResult {
  if (record.requestFingerprint !== requestFingerprint) throw new CreateWholesaleOrderError("IDEMPOTENCY_CONFLICT");
  if (!isOutcome(record.outcome)) throw new CreateWholesaleOrderError("INVALID_STATE");
  return mapOutcome(record.outcome);
}

function isWholesaleText(value: SalesIdempotencyRecord["outcome"]): value is string {
  return typeof value === "string";
}

function readWholesaleOwn(record: SalesIdempotencyRecord["outcome"], key: string): SalesIdempotencyRecord["outcome"] {
  if (typeof record !== "object" || record === null || Array.isArray(record)) return undefined;
  const desc = Object.getOwnPropertyDescriptor(record, key);
  return desc && "value" in desc ? desc.value : undefined;
}

function hasWholesaleHeader(value: SalesIdempotencyRecord["outcome"]): value is object {
  const status = readWholesaleOwn(value, "paymentStatus"), terms = readWholesaleOwn(value, "paymentTerms");
  return ([["kind", "CREATE_WHOLESALE_ORDER"], ["channel", "WHOLESALE"], ["fulfillmentStatus", "RESERVED"]] as const).every(([key, want]) => readWholesaleOwn(value, key) === want)
    && isWholesaleText(terms) && VALID_PAYMENT_TERMS.has(terms) && isWholesaleText(status) && VALID_PAYMENT_STATUSES.has(status);
}

function isWholesalePaymentSnapshot(entry: SalesIdempotencyRecord["outcome"]): boolean {
  const method = readWholesaleOwn(entry, "method"), money = readWholesaleOwn(entry, "amount"), ref = readWholesaleOwn(entry, "externalReference");
  const minorUnits = readWholesaleOwn(money, "minorUnits");
  return isWholesaleText(method) && VALID_PAYMENT_METHODS.has(method) && readWholesaleOwn(money, "currency") === V1_OPERATING_CURRENCY
    && isWholesaleText(minorUnits) && /^[1-9]\d*$/u.test(minorUnits) && (ref === null || isWholesaleText(ref));
}

function isOutcome(value: unknown): value is CreateWholesaleOrderOutcome {
  if (!hasWholesaleHeader(value)) return false;
  const createdAt = readWholesaleOwn(value, "createdAt"), items = readWholesaleOwn(value, "items"), orderId = readWholesaleOwn(value, "orderId"), payments = readWholesaleOwn(value, "payments");
  return isWholesaleText(orderId) && isWholesaleText(createdAt) && !Number.isNaN(Date.parse(createdAt))
    && Array.isArray(items) && Array.isArray(payments) && payments.every((entry) => isWholesalePaymentSnapshot(entry));
}

function parseWholesaleQuantity(raw: string): bigint {
  if (!isWholesaleText(raw) || !/^\d+$/u.test(raw)) throw new CreateWholesaleOrderError("INVALID_STATE");
  return BigInt(raw);
}

function mapOutcome(outcome: CreateWholesaleOrderOutcome): CreateWholesaleOrderResult {
  try {
    return {
      orderId: asOrderId(outcome.orderId), channel: outcome.channel, fulfillmentStatus: outcome.fulfillmentStatus,
      paymentTerms: outcome.paymentTerms, totalAmount: Money.fromSnapshot(outcome.totalAmount),
      paidAmount: Money.fromSnapshot(outcome.paidAmount), outstandingAmount: Money.fromSnapshot(outcome.outstandingAmount),
      paymentStatus: outcome.paymentStatus,
      items: outcome.items.map((item) => ({
        targetType: item.targetType, targetId: item.targetId, name: item.name, sku: item.sku,
        quantity: parseWholesaleQuantity(item.quantity), selectedPriceTier: null,
        baseUnitPrice: Money.fromSnapshot(item.baseUnitPrice), manualDiscountPerUnit: Money.fromSnapshot(item.manualDiscountPerUnit),
        finalUnitPrice: Money.fromSnapshot(item.finalUnitPrice), lineTotal: Money.fromSnapshot(item.lineTotal),
        bundleComponentsSnapshot: item.bundleComponentsSnapshot?.map((component) => ({
          productId: component.productId, requiredQuantity: parseWholesaleQuantity(component.requiredQuantity),
        })) ?? null,
      })),
      payments: outcome.payments.map((payment) => ({
        method: payment.method, amount: Money.fromSnapshot(payment.amount), externalReference: payment.externalReference,
      })),
      createdAt: new Date(outcome.createdAt),
    };
  } catch {
    throw new CreateWholesaleOrderError("INVALID_STATE");
  }
}

function resolveCreateErrorCode(error: Error): CreateWholesaleOrderErrorCode {
  if (error instanceof TransactionCommitError) return COMMIT_ERROR_MAP[error.reason];
  if (error instanceof SalesRepositoryError) return SALES_REPOSITORY_ERROR_MAP[error.code];
  if (error instanceof CatalogRepositoryError) return CATALOG_REPOSITORY_ERROR_MAP[error.code];
  if (error instanceof SalesDomainError) return SALES_DOMAIN_ERROR_MAP[error.code];
  if (error instanceof WholesaleInventoryCommerceWriterError) return WRITER_ERROR_MAP[error.code];
  return "PERSISTENCE_FAILED";
}

function mapCreateWholesaleOrderError(error: Error): CreateWholesaleOrderError {
  if (error instanceof CreateWholesaleOrderError) return error;
  return new CreateWholesaleOrderError(resolveCreateErrorCode(error), { cause: error });
}
