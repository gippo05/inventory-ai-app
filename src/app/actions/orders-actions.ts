"use server";

import { revalidatePath } from "next/cache";
import {
  asBundleId,
  asProductId,
  type CatalogRequestSelection,
} from "../../modules/catalog";
import {
  CancelWholesaleOrderError,
  CreateWholesaleOrderError,
  FulfillWholesaleOrderError,
  RecordOrderPaymentError,
  asOrderId,
  createSalesRequestRuntime,
  type CreateWholesaleOrderCommand,
  type CreateWholesaleOrderPayment,
  type RecordOrderPaymentCommand,
} from "../../modules/sales";
import { currencyCode, Money, V1_OPERATING_CURRENCY } from "../../shared/primitives/money";
import { parseCatalogSelection } from "../server/catalog-selection";
import { createRequestSupabaseClient } from "../server/supabase";
import {
  formatOrderMoney,
  lifecycleErrorMessage,
  paymentErrorMessage,
  wholesaleCreateErrorMessage,
} from "../presentation/orders/orders-presentation";
import type {
  OrderMutationState,
  WholesaleCreateState,
} from "../presentation/orders/orders-view-model";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const PAYMENT_METHODS = ["CASH", "GCASH", "MAYA", "BANK_TRANSFER", "CARD"] as const;
const PAYMENT_TERMS = ["PAY_NOW", "COD", "CREDIT_AR"] as const;
const TARGET_TYPES = ["PRODUCT", "BUNDLE"] as const;

class OrdersInputError extends Error {
  constructor(readonly code: string = "INVALID_STATE") {
    super("The Orders action payload is invalid.");
    this.name = "OrdersInputError";
  }
}

type JsonValue = string | number | boolean | null | readonly JsonValue[] | { readonly [key: string]: JsonValue };
type JsonRecord = { readonly [key: string]: JsonValue };
function record(value: unknown): JsonRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new OrdersInputError();
  return value as JsonRecord;
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function selection(value: CatalogRequestSelection): CatalogRequestSelection {
  const parsed = parseCatalogSelection({ businessId: text(value?.businessId), locationId: text(value?.locationId) });
  if (!parsed.ok) throw new OrdersInputError();
  return parsed.selection;
}

function parsePayload(formData: FormData): unknown {
  const raw = formData.get("payload");
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 100_000) throw new OrdersInputError();
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed;
  } catch {
    throw new OrdersInputError();
  }
}

function money(value: unknown): Money {
  const candidate = record(value);
  const minorUnits = text(candidate.minorUnits);
  const currency = text(candidate.currency);
  if (!/^-?\d+$/u.test(minorUnits) || currency !== V1_OPERATING_CURRENCY) throw new OrdersInputError("INVALID_CURRENCY");
  try {
    return Money.fromSnapshot({ minorUnits, currency: currencyCode(currency) });
  } catch {
    throw new OrdersInputError("INVALID_CURRENCY");
  }
}

function positiveQuantity(value: unknown): bigint {
  const raw = text(value);
  if (!/^[1-9]\d*$/u.test(raw)) throw new OrdersInputError("INVALID_QUANTITY");
  try {
    const parsed = BigInt(raw);
    if (parsed <= BigInt(0)) throw new OrdersInputError("INVALID_QUANTITY");
    return parsed;
  } catch (error) {
    if (error instanceof OrdersInputError) throw error;
    throw new OrdersInputError("INVALID_QUANTITY");
  }
}

function targetId(value: unknown): string {
  const result = text(value);
  if (!UUID_PATTERN.test(result)) throw new OrdersInputError("TARGET_NOT_FOUND");
  return result;
}

function parseWholesaleCommand(payload: unknown): CreateWholesaleOrderCommand {
  const candidate = record(payload);
  const idempotencyKey = text(candidate.idempotencyKey);
  const paymentTerms = text(candidate.paymentTerms);
  if (!idempotencyKey || idempotencyKey.length > 200) throw new OrdersInputError();
  const parsedPaymentTerms = PAYMENT_TERMS.find((entry) => entry === paymentTerms);
  if (!parsedPaymentTerms) throw new OrdersInputError("INVALID_PAYMENT_TERMS");
  const lines = parseWholesaleLines(candidate);
  const payments = parseWholesalePayments(candidate);
  return { idempotencyKey, paymentTerms: parsedPaymentTerms, lines, payments };
}

function parseWholesaleLines(candidate: JsonRecord): CreateWholesaleOrderCommand["lines"] {
  const rawLines = candidate.lines;
  if (!Array.isArray(rawLines) || rawLines.length === 0 || rawLines.length > 100) {
    throw new OrdersInputError("EMPTY_ORDER");
  }
  return rawLines.map((value) => {
    const line = record(value);
    const rawTargetType = text(line.targetType);
    const parsedTargetType = TARGET_TYPES.find((entry) => entry === rawTargetType);
    if (!parsedTargetType) throw new OrdersInputError("TARGET_NOT_FOUND");
    const id = targetId(line.targetId);
    const rawDiscount = line.manualDiscountPerUnit;
    return {
      targetType: parsedTargetType,
      targetId: parsedTargetType === "PRODUCT" ? asProductId(id) : asBundleId(id),
      quantity: positiveQuantity(line.quantity),
      negotiatedBaseUnitPrice: money(line.negotiatedBaseUnitPrice),
      manualDiscountPerUnit: rawDiscount === null || rawDiscount === undefined ? null : money(rawDiscount),
    };
  });
}

function parseWholesalePayments(candidate: JsonRecord): readonly CreateWholesaleOrderPayment[] {
  const rawPayments = candidate.payments;
  if (!Array.isArray(rawPayments) || rawPayments.length > 1) throw new OrdersInputError("INVALID_STATE");
  return rawPayments.map((value) => {
    const payment = record(value);
    const method = text(payment.method);
    const parsedMethod = PAYMENT_METHODS.find((entry) => entry === method);
    if (!parsedMethod) throw new OrdersInputError("INVALID_PAYMENT_METHOD");
    const rawReference = payment.externalReference;
    const externalReference = rawReference === null || rawReference === undefined ? null : text(rawReference);
    if (externalReference !== null && externalReference.length > 200) throw new OrdersInputError();
    return {
      method: parsedMethod,
      amount: money(payment.amount),
      externalReference: externalReference || null,
    };
  });
}

interface ParsedLifecyclePayload {
  readonly orderId: ReturnType<typeof asOrderId>;
  readonly idempotencyKey: string;
}

function parseLifecyclePayload(payload: unknown): ParsedLifecyclePayload {
  const candidate = record(payload);
  const orderId = text(candidate.orderId);
  const idempotencyKey = text(candidate.idempotencyKey);
  if (!UUID_PATTERN.test(orderId) || !idempotencyKey || idempotencyKey.length > 200) throw new OrdersInputError();
  return { orderId: asOrderId(orderId), idempotencyKey };
}

function parsePaymentPayload(payload: unknown): RecordOrderPaymentCommand {
  const candidate = record(payload);
  const orderId = text(candidate.orderId);
  const idempotencyKey = text(candidate.idempotencyKey);
  const method = text(candidate.method);
  const rawReference = candidate.externalReference;
  const externalReference = rawReference === null || rawReference === undefined ? null : text(rawReference);
  if (!UUID_PATTERN.test(orderId) || !idempotencyKey || idempotencyKey.length > 200) throw new OrdersInputError();
  const parsedMethod = PAYMENT_METHODS.find((entry) => entry === method);
  if (!parsedMethod) throw new OrdersInputError("INVALID_PAYMENT_METHOD");
  if (externalReference !== null && externalReference.length > 200) throw new OrdersInputError();
  return {
    orderId: asOrderId(orderId),
    idempotencyKey,
    method: parsedMethod,
    amount: money(candidate.amount),
    externalReference: externalReference || null,
  };
}

function wholesaleFailure(error: unknown): WholesaleCreateState {
  const code = error instanceof CreateWholesaleOrderError
    ? error.code
    : error instanceof OrdersInputError
      ? error.code
      : "PERSISTENCE_FAILED";
  return { status: "ERROR", code, message: wholesaleCreateErrorMessage(code) };
}

function lifecycleFailure(error: unknown, action: "FULFILL" | "CANCEL"): OrderMutationState {
  const code = error instanceof FulfillWholesaleOrderError || error instanceof CancelWholesaleOrderError
    ? error.code
    : error instanceof OrdersInputError
      ? error.code
      : "PERSISTENCE_FAILED";
  return { status: "ERROR", code, message: lifecycleErrorMessage(code, action) };
}

function paymentFailure(error: unknown): OrderMutationState {
  const code = error instanceof RecordOrderPaymentError
    ? error.code
    : error instanceof OrdersInputError
      ? error.code
      : "PERSISTENCE_FAILED";
  return { status: "ERROR", code, message: paymentErrorMessage(code) };
}

export async function createWholesaleOrderAction(
  verifiedSelection: CatalogRequestSelection,
  _previous: WholesaleCreateState,
  formData: FormData,
): Promise<WholesaleCreateState> {
  let runtime: Awaited<ReturnType<typeof createSalesRequestRuntime>> | undefined;
  try {
    const selected = selection(verifiedSelection);
    const command = parseWholesaleCommand(parsePayload(formData));
    const supabase = await createRequestSupabaseClient();
    runtime = await createSalesRequestRuntime(supabase, selected);
    const result = await runtime.createWholesaleOrder.execute(command);
    try {
      revalidatePath("/orders");
      revalidatePath("/orders/new");
      revalidatePath("/inventory");
    } catch {
      void 0;
    }
    return { status: "SUCCESS", orderId: result.orderId, message: "Wholesale Order reserved. Review the Order detail for the next legal action." };
  } catch (error) {
    return wholesaleFailure(error);
  } finally {
    try {
      await runtime?.close();
    } catch {
      void 0;
    }
  }
}

export async function fulfillWholesaleOrderAction(
  verifiedSelection: CatalogRequestSelection,
  _previous: OrderMutationState,
  formData: FormData,
): Promise<OrderMutationState> {
  let runtime: Awaited<ReturnType<typeof createSalesRequestRuntime>> | undefined;
  try {
    const selected = selection(verifiedSelection);
    const command = parseLifecyclePayload(parsePayload(formData));
    const supabase = await createRequestSupabaseClient();
    runtime = await createSalesRequestRuntime(supabase, selected);
    await runtime.fulfillWholesaleOrder.execute(command);
    try {
      revalidatePath("/orders");
      revalidatePath(`/orders/${command.orderId}`);
      revalidatePath("/inventory");
    } catch {
      void 0;
    }
    return { status: "SUCCESS", message: "Wholesale Order fulfilled and its reservation was consumed." };
  } catch (error) {
    return lifecycleFailure(error, "FULFILL");
  } finally {
    try {
      await runtime?.close();
    } catch {
      void 0;
    }
  }
}

export async function cancelWholesaleOrderAction(
  verifiedSelection: CatalogRequestSelection,
  _previous: OrderMutationState,
  formData: FormData,
): Promise<OrderMutationState> {
  let runtime: Awaited<ReturnType<typeof createSalesRequestRuntime>> | undefined;
  try {
    const selected = selection(verifiedSelection);
    const command = parseLifecyclePayload(parsePayload(formData));
    const supabase = await createRequestSupabaseClient();
    runtime = await createSalesRequestRuntime(supabase, selected);
    await runtime.cancelWholesaleOrder.execute(command);
    try {
      revalidatePath("/orders");
      revalidatePath(`/orders/${command.orderId}`);
      revalidatePath("/inventory");
    } catch {
      void 0;
    }
    return { status: "SUCCESS", message: "Wholesale Order cancelled and its reservation was released." };
  } catch (error) {
    return lifecycleFailure(error, "CANCEL");
  } finally {
    try {
      await runtime?.close();
    } catch {
      void 0;
    }
  }
}

export async function recordOrderPaymentAction(
  verifiedSelection: CatalogRequestSelection,
  _previous: OrderMutationState,
  formData: FormData,
): Promise<OrderMutationState> {
  let runtime: Awaited<ReturnType<typeof createSalesRequestRuntime>> | undefined;
  try {
    const selected = selection(verifiedSelection);
    const command = parsePaymentPayload(parsePayload(formData));
    const supabase = await createRequestSupabaseClient();
    runtime = await createSalesRequestRuntime(supabase, selected);
    const result = await runtime.recordOrderPayment.execute(command);
    try {
      revalidatePath("/orders");
      revalidatePath(`/orders/${command.orderId}`);
    } catch {
      void 0;
    }
    return { status: "SUCCESS", message: `Payment recorded. Outstanding balance: ${formatOrderMoney(result.outstandingAmount.toSnapshot())}.` };
  } catch (error) {
    return paymentFailure(error);
  } finally {
    try {
      await runtime?.close();
    } catch {
      void 0;
    }
  }
}
