import { randomUUID } from "node:crypto";

import {
  Capability,
  hasCapability,
} from "../../../organization";
import {
  CatalogRepositoryError,
  type CatalogCommerceBundleTarget,
  type CatalogCommerceProductTarget,
  type CatalogCommerceReaderFactory,
} from "../../../catalog";
import {
  WholesaleInventoryCommerceWriterError,
  WHOLESALE_RESERVATION_SOURCE_NAMESPACE,
  type WholesaleInventoryCommerceWriterFactory,
  type WholesaleReservationDemand,
} from "../../../inventory";
import type { ExecutionContext } from "../../../../shared/primitives/execution-context";
import type { Clock } from "../../../../shared/primitives/clock";
import { systemClock } from "../../../../shared/primitives/clock";
import type { BusinessId } from "../../../../shared/primitives/identifiers";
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
  SalesDomainError,
  sumOrderItems,
  type BundleComponentSnapshot,
  type OrderItemSnapshot,
  type PaymentMethod,
  type PaymentRecord,
} from "../../domain/entities";
import { asOrderId, asOrderItemId, asPaymentId, type OrderId } from "../../domain/identifiers";
import {
  SalesRepositoryError,
  type SalesIdempotencyRecord,
  type SalesRepositoryFactory,
} from "../ports/sales-repository";
import type { SalesExecutionContextProvider } from "../ports/sales-context";

export const CREATE_WHOLESALE_ORDER_OPERATION_NAMESPACE = "sales.create-wholesale-order" as const;
export const WHOLESALE_ORDER_RESERVED_EVENT_TYPE = "sales.wholesale_order_reserved.v1" as const;

const MAX_PERSISTED_QUANTITY = BigInt("9223372036854775807");
const INTERNAL_OPERATION_SETTING = "request.sales_internal_operation";
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
  constructor(readonly code: CreateWholesaleOrderErrorCode) {
    super(`CreateWholesaleOrder failed: ${code}`);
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
      return await this.transactions.withinActorTransaction(context.actorId, async (transaction) => {
        return this.executeInTransaction(transaction, context, normalized, requestFingerprint);
      });
    } catch (error) {
      if (error instanceof CreateWholesaleOrderError) throw error;
      if (error instanceof SalesRepositoryError) throw mapSalesRepositoryError(error);
      if (error instanceof CatalogRepositoryError) {
        if (error.code === "NOT_AUTHORIZED") throw new CreateWholesaleOrderError("NOT_AUTHORIZED");
        if (error.code === "INVALID_REFERENCE") throw new CreateWholesaleOrderError("TARGET_NOT_FOUND");
      }
      if (error instanceof SalesDomainError) throw mapSalesDomainError(error);
      if (error instanceof WholesaleInventoryCommerceWriterError) {
        if (error.code === "NOT_AUTHORIZED") throw new CreateWholesaleOrderError("NOT_AUTHORIZED");
        if (error.code === "INSUFFICIENT_AVAILABLE") throw new CreateWholesaleOrderError("INSUFFICIENT_AVAILABLE");
        if (error.code === "VALIDATION_FAILED") throw new CreateWholesaleOrderError("INVALID_STATE");
        if (error.code === "INVALID_STATE") throw new CreateWholesaleOrderError("INVALID_STATE");
      }
      throw new CreateWholesaleOrderError("PERSISTENCE_FAILED");
    }
  }

  private async executeInTransaction(
    transaction: TransactionContext,
    context: ExecutionContext,
    command: NormalizedCreateWholesaleOrderCommand,
    requestFingerprint: string,
  ): Promise<CreateWholesaleOrderResult> {
    const previousMarker = await readOperationMarker(transaction);
    await transaction.query("select set_config($1, $2, true)", [
      INTERNAL_OPERATION_SETTING,
      CREATE_WHOLESALE_ORDER_OPERATION_NAMESPACE,
    ]);
    let markerSet = true;
    let transactionAborted = false;
    try {
      const sales = this.salesRepositories.forTransaction(transaction);
      const claim = await sales.claimIdempotency({
        businessId: context.businessId,
        operationNamespace: CREATE_WHOLESALE_ORDER_OPERATION_NAMESPACE,
        idempotencyKey: command.idempotencyKey,
        requestFingerprint,
        actorId: context.actorId,
      });
      if (claim.kind === "COMMITTED") return decodeOutcome(claim.record, requestFingerprint);

      const catalog = this.catalogReaders.forTransaction(transaction);
      const targets = await resolveTargets(catalog, context.businessId, command.lines);
      const computed = computeWholesaleOrder(command, targets, context);
      const orderId = asOrderId(randomUUID());
      const createdAt = this.clock.now();
      const itemIds = command.lines.map(() => asOrderItemId(randomUUID()));
      const paymentIds = command.payments.map(() => asPaymentId(randomUUID()));

      const demands = buildReservationDemands(command.lines, itemIds, targets);
      const inventory = this.inventoryWriters.forTransaction(transaction);
      await inventory.reserveWholesale({
        executionContext: context,
        sourceNamespace: WHOLESALE_RESERVATION_SOURCE_NAMESPACE,
        sourceReference: orderId,
        demands,
      });

      await sales.createOrder({
        id: orderId,
        businessId: context.businessId,
        locationId: context.locationId,
        channel: "WHOLESALE",
        paymentTerms: command.paymentTerms,
        fulfillmentStatus: "RESERVED",
        totalAmount: computed.totalAmount,
        createdBy: context.actorId,
        createdAt,
        fulfilledAt: null,
      });
      await sales.createOrderItems(command.lines.map((line, index) => ({
        id: itemIds[index]!,
        orderId,
        businessId: context.businessId,
        createdAt,
        ...computed.itemSnapshots[index]!,
      })));
      if (command.payments.length > 0) {
        await sales.createPayments(command.payments.map((payment, index) => ({
          id: paymentIds[index]!,
          orderId,
          businessId: context.businessId,
          method: payment.method,
          amount: payment.amount,
          externalReference: payment.externalReference ?? null,
          recordedBy: context.actorId,
          recordedAt: createdAt,
        })));
      }

      const outcome = createOutcome(orderId, command.paymentTerms, computed, createdAt);
      await sales.appendOutboxEvent({
        id: randomUUID(),
        businessId: context.businessId,
        aggregateType: "ORDER",
        aggregateId: orderId,
        eventType: WHOLESALE_ORDER_RESERVED_EVENT_TYPE,
        payload: {
          orderId,
          businessId: context.businessId,
          locationId: context.locationId,
          channel: "WHOLESALE",
          paymentTerms: command.paymentTerms,
          fulfillmentStatus: "RESERVED",
          totalAmount: computed.totalAmount.toSnapshot(),
          paidAmount: computed.paymentState.paidAmount.toSnapshot(),
          outstandingAmount: computed.paymentState.outstandingAmount.toSnapshot(),
          paymentStatus: computed.paymentState.paymentStatus,
          createdAt: createdAt.toISOString(),
        },
        actorId: context.actorId,
        operationNamespace: CREATE_WHOLESALE_ORDER_OPERATION_NAMESPACE,
        idempotencyKey: command.idempotencyKey,
      });
      await sales.completeIdempotency(claim.recordId, outcome);
      return mapOutcome(outcome);
    } catch (error) {
      if (error instanceof SalesRepositoryError) transactionAborted = error.transactionAborted;
      if (error instanceof WholesaleInventoryCommerceWriterError) transactionAborted = error.transactionAborted;
      if (error instanceof CatalogRepositoryError) transactionAborted = error.transactionAborted;
      if (!(error instanceof CreateWholesaleOrderError)
        && !(error instanceof SalesRepositoryError)
        && !(error instanceof WholesaleInventoryCommerceWriterError)
        && !(error instanceof CatalogRepositoryError)
        && isPostgresError(error)) {
        // Unknown provider errors may have aborted the transaction; do not
        // issue follow-up SQL against an aborted caller-owned transaction.
        transactionAborted = true;
      }
      throw error;
    } finally {
      if (markerSet && !transactionAborted) {
        await transaction.query("select set_config($1, $2, true)", [
          INTERNAL_OPERATION_SETTING,
          previousMarker ?? "",
        ]);
      }
      markerSet = false;
    }
  }
}

function normalizeCommand(command: CreateWholesaleOrderCommand): NormalizedCreateWholesaleOrderCommand {
  const candidate = command as CreateWholesaleOrderCommand | null | undefined;
  return {
    idempotencyKey: typeof candidate?.idempotencyKey === "string" ? candidate.idempotencyKey.trim() : (candidate?.idempotencyKey as never),
    paymentTerms: candidate?.paymentTerms as CreateWholesaleOrderCommand["paymentTerms"],
    lines: Array.isArray(candidate?.lines)
      ? candidate.lines.map((line) => ({
        ...line,
        targetId: typeof line.targetId === "string" ? line.targetId.trim() : line.targetId,
        manualDiscountPerUnit: line.manualDiscountPerUnit ?? null,
      }))
      : (candidate?.lines as readonly CreateWholesaleOrderLine[]),
    payments: Array.isArray(candidate?.payments)
      ? candidate.payments.map((payment) => ({
        ...payment,
        externalReference: typeof payment.externalReference === "string"
          ? payment.externalReference.trim() || null
          : payment.externalReference ?? null,
      }))
      : [],
  };
}

function validateCommand(command: NormalizedCreateWholesaleOrderCommand): void {
  if (!command || typeof command.idempotencyKey !== "string" || command.idempotencyKey.length === 0) {
    throw new CreateWholesaleOrderError("INVALID_STATE");
  }
  if (command.paymentTerms !== "PAY_NOW" && command.paymentTerms !== "COD" && command.paymentTerms !== "CREDIT_AR") {
    throw new CreateWholesaleOrderError("INVALID_PAYMENT_TERMS");
  }
  if (!Array.isArray(command.lines) || command.lines.length === 0) {
    throw new CreateWholesaleOrderError("EMPTY_ORDER");
  }
  if (!Array.isArray(command.payments)) throw new CreateWholesaleOrderError("INVALID_STATE");
  for (const line of command.lines) {
    if ((line.targetType !== "PRODUCT" && line.targetType !== "BUNDLE")
      || typeof line.targetId !== "string" || !UUID_PATTERN.test(line.targetId)) {
      throw new CreateWholesaleOrderError("TARGET_NOT_FOUND");
    }
    if (typeof line.quantity !== "bigint" || line.quantity <= BigInt(0) || line.quantity > MAX_PERSISTED_QUANTITY) {
      throw new CreateWholesaleOrderError("INVALID_QUANTITY");
    }
    if (!(line.negotiatedBaseUnitPrice instanceof Money)
      || line.negotiatedBaseUnitPrice.currency !== V1_OPERATING_CURRENCY) {
      throw new CreateWholesaleOrderError("INVALID_CURRENCY");
    }
    if (line.negotiatedBaseUnitPrice.isNegative()) throw new CreateWholesaleOrderError("INVALID_NEGOTIATED_PRICE");
    if (line.manualDiscountPerUnit !== null && line.manualDiscountPerUnit !== undefined) {
      if (!(line.manualDiscountPerUnit instanceof Money)
        || line.manualDiscountPerUnit.currency !== V1_OPERATING_CURRENCY) {
        throw new CreateWholesaleOrderError("INVALID_CURRENCY");
      }
      if (line.manualDiscountPerUnit.isNegative()
        || line.manualDiscountPerUnit.compare(line.negotiatedBaseUnitPrice) > 0) {
        throw new CreateWholesaleOrderError("INVALID_MANUAL_DISCOUNT");
      }
    }
  }
  for (const payment of command.payments) {
    if (!isPaymentMethod(payment.method)) throw new CreateWholesaleOrderError("INVALID_PAYMENT_METHOD");
    if (!(payment.amount instanceof Money) || payment.amount.currency !== V1_OPERATING_CURRENCY) {
      throw new CreateWholesaleOrderError("INVALID_CURRENCY");
    }
    if (payment.amount.isNegative() || payment.amount.isZero()) {
      throw new CreateWholesaleOrderError("INVALID_STATE");
    }
    if (payment.externalReference !== null && payment.externalReference !== undefined
      && typeof payment.externalReference !== "string") {
      throw new CreateWholesaleOrderError("INVALID_STATE");
    }
  }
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

async function resolveTargets(
  catalog: ReturnType<CatalogCommerceReaderFactory["forTransaction"]>,
  businessId: BusinessId,
  lines: readonly CreateWholesaleOrderLine[],
): Promise<ReadonlyMap<string, ResolvedWholesaleTarget>> {
  const bundles = [...new Set(lines.filter((line) => line.targetType === "BUNDLE").map((line) => line.targetId))]
    .sort((left, right) => left.localeCompare(right));
  const products = new Set<string>(lines.filter((line) => line.targetType === "PRODUCT").map((line) => line.targetId));
  const targets = new Map<string, ResolvedWholesaleTarget>();

  for (const bundleId of bundles) {
    const bundle = await catalog.resolveBundle(businessId, bundleId as BundleId);
    if (!bundle) throw new CreateWholesaleOrderError("TARGET_NOT_FOUND");
    targets.set(targetKey("BUNDLE", bundleId), { target: bundle, cogs: null });
    for (const component of bundle.components) products.add(component.productId);
  }
  for (const productId of [...products].sort((left, right) => left.localeCompare(right))) {
    const product = await catalog.resolveProduct(businessId, productId as ProductId);
    if (!product) throw new CreateWholesaleOrderError("TARGET_NOT_FOUND");
    targets.set(targetKey("PRODUCT", productId), { target: product, cogs: product.currentCost });
  }
  for (const bundleId of bundles) {
    const bundle = targets.get(targetKey("BUNDLE", bundleId))?.target;
    if (!bundle || bundle.targetType !== "BUNDLE") throw new CreateWholesaleOrderError("INVALID_STATE");
    let cogs: Money | null = Money.zero(V1_OPERATING_CURRENCY);
    for (const component of bundle.components) {
      const product = targets.get(targetKey("PRODUCT", component.productId))?.target;
      if (!product || product.targetType !== "PRODUCT") throw new CreateWholesaleOrderError("TARGET_NOT_FOUND");
      if (product.currentCost === null) {
        cogs = null;
        break;
      }
      cogs = cogs?.plus(product.currentCost.times(component.requiredQuantity)) ?? null;
    }
    targets.set(targetKey("BUNDLE", bundleId), { target: bundle, cogs });
  }
  return targets;
}

function computeWholesaleOrder(
  command: NormalizedCreateWholesaleOrderCommand,
  targets: ReadonlyMap<string, ResolvedWholesaleTarget>,
  context: ExecutionContext,
): ComputedWholesaleOrder {
  const itemSnapshots = command.lines.map((line) => {
    const resolved = targets.get(targetKey(line.targetType, line.targetId));
    if (!resolved || resolved.target.targetType !== line.targetType) throw new CreateWholesaleOrderError("TARGET_NOT_FOUND");
    const bundleComponentsSnapshot = resolved.target.targetType === "BUNDLE"
      ? resolved.target.components.map((component) => ({
        productId: component.productId,
        requiredQuantity: component.requiredQuantity,
      }))
      : null;
    if (line.manualDiscountPerUnit && !line.manualDiscountPerUnit.isZero()
      && !hasCapability(context.role, Capability.APPLY_MANUAL_DISCOUNT)) {
      throw new CreateWholesaleOrderError("NOT_AUTHORIZED");
    }
    try {
      return calculateOrderItemSnapshot({
        targetType: line.targetType,
        targetId: line.targetId,
        nameSnapshot: resolved.target.name,
        skuSnapshot: resolved.target.sku,
        quantity: line.quantity,
        selectedPriceTier: null,
        baseUnitPrice: line.negotiatedBaseUnitPrice,
        manualDiscountPerUnit: line.manualDiscountPerUnit,
        unitCostSnapshot: resolved.cogs,
        bundleComponentsSnapshot,
      });
    } catch (error) {
      if (error instanceof SalesDomainError) {
        if (error.code === "INVALID_CURRENCY") throw new CreateWholesaleOrderError("INVALID_CURRENCY");
        if (error.code === "INVALID_QUANTITY") throw new CreateWholesaleOrderError("INVALID_QUANTITY");
        if (error.code === "INVALID_MANUAL_DISCOUNT") throw new CreateWholesaleOrderError("INVALID_MANUAL_DISCOUNT");
        if (error.code === "INVALID_ORDER_STATE") throw new CreateWholesaleOrderError("INVALID_STATE");
      }
      throw error;
    }
  });
  const totalAmount = sumOrderItems(itemSnapshots);
  const payments = command.payments;
  let paymentState: ReturnType<typeof derivePaymentState>;
  try {
    paymentState = derivePaymentState(totalAmount, payments.map(toPaymentRecord));
  } catch (error) {
    if (error instanceof SalesDomainError && error.code === "OVERPAYMENT_NOT_SUPPORTED") {
      throw new CreateWholesaleOrderError("OVERPAYMENT_NOT_SUPPORTED");
    }
    if (error instanceof SalesDomainError && error.code === "INVALID_PAYMENT") {
      throw new CreateWholesaleOrderError("INVALID_STATE");
    }
    throw error;
  }
  if (command.paymentTerms === "PAY_NOW" && paymentState.paidAmount.compare(totalAmount) < 0) {
    throw new CreateWholesaleOrderError("INSUFFICIENT_PAYMENT");
  }
  return { itemSnapshots, totalAmount, payments, paymentState };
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
  return {
    method: payment.method,
    amount: payment.amount,
    externalReference: payment.externalReference ?? null,
  };
}

function createOutcome(
  orderId: OrderId,
  paymentTerms: NormalizedCreateWholesaleOrderCommand["paymentTerms"],
  computed: ComputedWholesaleOrder,
  createdAt: Date,
): CreateWholesaleOrderOutcome {
  return {
    kind: "CREATE_WHOLESALE_ORDER",
    orderId,
    channel: "WHOLESALE",
    fulfillmentStatus: "RESERVED",
    paymentTerms,
    totalAmount: computed.totalAmount.toSnapshot(),
    paidAmount: computed.paymentState.paidAmount.toSnapshot(),
    outstandingAmount: computed.paymentState.outstandingAmount.toSnapshot(),
    paymentStatus: computed.paymentState.paymentStatus,
    items: computed.itemSnapshots.map((item) => ({
      targetType: item.targetType,
      targetId: item.targetId,
      name: item.nameSnapshot,
      sku: item.skuSnapshot,
      quantity: item.quantity.toString(),
      selectedPriceTier: null,
      baseUnitPrice: item.baseUnitPrice.toSnapshot(),
      manualDiscountPerUnit: item.manualDiscountPerUnit.toSnapshot(),
      finalUnitPrice: item.finalUnitPrice.toSnapshot(),
      lineTotal: item.lineTotal.toSnapshot(),
      bundleComponentsSnapshot: item.bundleComponentsSnapshot?.map((component) => ({
        productId: component.productId,
        requiredQuantity: component.requiredQuantity.toString(),
      })) ?? null,
    })),
    payments: computed.payments.map((payment) => ({
      method: payment.method,
      amount: payment.amount.toSnapshot(),
      externalReference: payment.externalReference ?? null,
    })),
    createdAt: createdAt.toISOString(),
  };
}

function decodeOutcome(record: SalesIdempotencyRecord, requestFingerprint: string): CreateWholesaleOrderResult {
  if (record.requestFingerprint !== requestFingerprint) throw new CreateWholesaleOrderError("IDEMPOTENCY_CONFLICT");
  if (!isOutcome(record.outcome)) throw new CreateWholesaleOrderError("INVALID_STATE");
  return mapOutcome(record.outcome);
}

function isOutcome(value: unknown): value is CreateWholesaleOrderOutcome {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<CreateWholesaleOrderOutcome>;
  return candidate.kind === "CREATE_WHOLESALE_ORDER"
    && candidate.channel === "WHOLESALE"
    && candidate.fulfillmentStatus === "RESERVED"
    && (candidate.paymentTerms === "PAY_NOW" || candidate.paymentTerms === "COD" || candidate.paymentTerms === "CREDIT_AR")
    && typeof candidate.orderId === "string"
    && typeof candidate.createdAt === "string"
    && Array.isArray(candidate.items)
    && Array.isArray(candidate.payments);
}

function mapOutcome(outcome: CreateWholesaleOrderOutcome): CreateWholesaleOrderResult {
  try {
    return {
      orderId: asOrderId(outcome.orderId),
      channel: outcome.channel,
      fulfillmentStatus: outcome.fulfillmentStatus,
      paymentTerms: outcome.paymentTerms,
      totalAmount: Money.fromSnapshot(outcome.totalAmount),
      paidAmount: Money.fromSnapshot(outcome.paidAmount),
      outstandingAmount: Money.fromSnapshot(outcome.outstandingAmount),
      paymentStatus: outcome.paymentStatus,
      items: outcome.items.map((item) => ({
        targetType: item.targetType,
        targetId: item.targetId,
        name: item.name,
        sku: item.sku,
        quantity: BigInt(item.quantity),
        selectedPriceTier: null,
        baseUnitPrice: Money.fromSnapshot(item.baseUnitPrice),
        manualDiscountPerUnit: Money.fromSnapshot(item.manualDiscountPerUnit),
        finalUnitPrice: Money.fromSnapshot(item.finalUnitPrice),
        lineTotal: Money.fromSnapshot(item.lineTotal),
        bundleComponentsSnapshot: item.bundleComponentsSnapshot?.map((component) => ({
          productId: component.productId,
          requiredQuantity: BigInt(component.requiredQuantity),
        })) ?? null,
      })),
      payments: outcome.payments.map((payment) => ({
        method: payment.method,
        amount: Money.fromSnapshot(payment.amount),
        externalReference: payment.externalReference,
      })),
      createdAt: new Date(outcome.createdAt),
    };
  } catch {
    throw new CreateWholesaleOrderError("INVALID_STATE");
  }
}

function isPaymentMethod(value: unknown): value is PaymentMethod {
  return value === "CASH" || value === "GCASH" || value === "MAYA" || value === "BANK_TRANSFER" || value === "CARD";
}

async function readOperationMarker(transaction: TransactionContext): Promise<string | null> {
  const rows = await transaction.query("select current_setting($1, true) as value", [INTERNAL_OPERATION_SETTING]);
  const value = rows[0]?.value;
  return typeof value === "string" && value.length > 0 ? value : null;
}

function mapSalesRepositoryError(error: SalesRepositoryError): CreateWholesaleOrderError {
  if (error.code === "IDEMPOTENCY_CONFLICT") return new CreateWholesaleOrderError("IDEMPOTENCY_CONFLICT");
  if (error.code === "NOT_AUTHORIZED") return new CreateWholesaleOrderError("NOT_AUTHORIZED");
  if (error.code === "INVALID_STATE") return new CreateWholesaleOrderError("INVALID_STATE");
  return new CreateWholesaleOrderError("PERSISTENCE_FAILED");
}

function mapSalesDomainError(error: SalesDomainError): CreateWholesaleOrderError {
  if (error.code === "INVALID_CURRENCY") return new CreateWholesaleOrderError("INVALID_CURRENCY");
  if (error.code === "INVALID_QUANTITY") return new CreateWholesaleOrderError("INVALID_QUANTITY");
  if (error.code === "INVALID_MANUAL_DISCOUNT") return new CreateWholesaleOrderError("INVALID_MANUAL_DISCOUNT");
  if (error.code === "OVERPAYMENT_NOT_SUPPORTED") return new CreateWholesaleOrderError("OVERPAYMENT_NOT_SUPPORTED");
  return new CreateWholesaleOrderError("INVALID_STATE");
}
