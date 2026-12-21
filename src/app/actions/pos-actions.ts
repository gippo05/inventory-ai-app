"use server";

import { revalidatePath } from "next/cache";
import {
  createSalesRequestRuntime,
  CompletePhysicalSaleError,
  type CompletePhysicalSaleCommand,
  type CompletePhysicalSaleResult,
} from "../../modules/sales";
import { asBundleId, asProductId, type CatalogRequestSelection } from "../../modules/catalog";
import { V1_OPERATING_CURRENCY, Money, type MoneySnapshot } from "../../shared/primitives/money";
import { presentPosCheckoutError } from "../presentation/pos/pos-presentation";
import type {
  PosCheckoutErrorCode,
  PosCheckoutState,
  PosSaleResultViewModel,
} from "../presentation/pos/pos-view-model";
import { parseCatalogSelection } from "../server/catalog-selection";
import { createRequestSupabaseClient } from "../server/supabase";

type JsonValue = string | number | boolean | null | readonly JsonValue[] | { readonly [key: string]: JsonValue };
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PAYMENT_METHODS = new Set(["CASH", "GCASH", "MAYA", "BANK_TRANSFER", "CARD"]);
const PRICE_TIERS = new Set(["RETAIL", "TECHNICIAN"]);

class PosInputError extends Error {
  constructor(readonly code: PosCheckoutErrorCode = "INVALID_STATE") {
    super("The POS checkout payload is invalid.");
    this.name = "PosInputError";
  }
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new PosInputError();
  return value as Record<string, unknown>;
}

function stringValue(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function validatedSelection(selection: CatalogRequestSelection): CatalogRequestSelection {
  const candidate = selection as unknown as Record<string, unknown>;
  const result = parseCatalogSelection({
    businessId: stringValue(candidate.businessId),
    locationId: stringValue(candidate.locationId),
  });
  if (!result.ok) throw new PosInputError("INVALID_STATE");
  return result.selection;
}

function moneySnapshot(value: unknown): Money {
  const candidate = record(value);
  const minorUnits = stringValue(candidate.minorUnits);
  const currency = stringValue(candidate.currency);
  if (!minorUnits || !currency) throw new PosInputError("INVALID_CURRENCY");
  try {
    const money = Money.fromSnapshot({
      minorUnits,
      currency: currency as MoneySnapshot["currency"],
    });
    if (money.currency !== V1_OPERATING_CURRENCY) throw new PosInputError("INVALID_CURRENCY");
    return money;
  } catch (error) {
    if (error instanceof PosInputError) throw error;
    throw new PosInputError("INVALID_CURRENCY");
  }
}

function quantity(value: unknown): bigint {
  const raw = stringValue(value);
  if (!/^[1-9]\d*$/.test(raw)) throw new PosInputError("INVALID_QUANTITY");
  try {
    const parsed = BigInt(raw);
    if (parsed <= BigInt(0)) throw new PosInputError("INVALID_QUANTITY");
    return parsed;
  } catch (error) {
    if (error instanceof PosInputError) throw error;
    throw new PosInputError("INVALID_QUANTITY");
  }
}

function targetId(value: unknown): string {
  const raw = stringValue(value);
  if (!UUID_PATTERN.test(raw)) throw new PosInputError("INVALID_STATE");
  return raw;
}

function parseCommand(payload: unknown): CompletePhysicalSaleCommand {
  const candidate = record(payload);
  const idempotencyKey = stringValue(candidate.idempotencyKey);
  if (!idempotencyKey || idempotencyKey.length > 200) throw new PosInputError("INVALID_STATE");

  const rawLines = candidate.lines;
  const rawPayments = candidate.payments;
  if (!Array.isArray(rawLines) || rawLines.length === 0 || rawLines.length > 100) throw new PosInputError("EMPTY_SALE");
  if (!Array.isArray(rawPayments) || rawPayments.length === 0 || rawPayments.length > 20) throw new PosInputError("PAYMENT_REQUIRED");

  const lines = rawLines.map((value) => parseSaleLine(value));
  const payments = rawPayments.map((value) => parseSalePayment(value));

  return { idempotencyKey, lines, payments };
}

function parseSaleLine(value: JsonValue): CompletePhysicalSaleCommand["lines"][number] {
  const line = record(value);
  const targetType = stringValue(line.targetType);
  const rawTargetId = targetId(line.targetId);
  const selectedPriceTier = stringValue(line.selectedPriceTier);
  if (targetType !== "PRODUCT" && targetType !== "BUNDLE") throw new PosInputError("INVALID_STATE");
  if (!PRICE_TIERS.has(selectedPriceTier)) throw new PosInputError("INVALID_STATE");
  const expectedBaseUnitPrice = moneySnapshot(line.expectedBaseUnitPrice);
  const rawDiscount = line.manualDiscountPerUnit;
  const manualDiscountPerUnit = rawDiscount === null || rawDiscount === undefined
    ? null
    : moneySnapshot(rawDiscount);
  if (manualDiscountPerUnit?.isNegative()) throw new PosInputError("INVALID_MANUAL_DISCOUNT");
  return {
    targetType,
    targetId: targetType === "PRODUCT" ? asProductId(rawTargetId) : asBundleId(rawTargetId),
    quantity: quantity(line.quantity),
    selectedPriceTier,
    expectedBaseUnitPrice,
    manualDiscountPerUnit,
  } as CompletePhysicalSaleCommand["lines"][number];
}

function parseSalePayment(value: JsonValue): CompletePhysicalSaleCommand["payments"][number] {
  const payment = record(value);
  const method = stringValue(payment.method);
  if (!PAYMENT_METHODS.has(method)) throw new PosInputError("INVALID_PAYMENT_METHOD");
  const externalReferenceValue = payment.externalReference;
  const externalReference = externalReferenceValue === null || externalReferenceValue === undefined
    ? null
    : stringValue(externalReferenceValue);
  if (externalReference !== null && externalReference.length > 200) throw new PosInputError("INVALID_STATE");
  return {
    method,
    amount: moneySnapshot(payment.amount),
    externalReference: externalReference || null,
  } as CompletePhysicalSaleCommand["payments"][number];
}

function safeErrorCode(error: CompletePhysicalSaleError): PosCheckoutErrorCode {
  return error.code as unknown as PosCheckoutErrorCode;
}

function failure(error: unknown): PosCheckoutState {
  const code = error instanceof CompletePhysicalSaleError
    ? safeErrorCode(error)
    : error instanceof PosInputError
      ? error.code
      : "PERSISTENCE_FAILED";
  const presentation = presentPosCheckoutError(code);
  return {
    status: "ERROR",
    code,
    message: presentation.message,
    cartPreserved: true,
  };
}

function mapResult(result: CompletePhysicalSaleResult): PosSaleResultViewModel {
  return {
    orderId: result.orderId,
    totalAmount: result.totalAmount.toSnapshot(),
    paidAmount: result.paidAmount.toSnapshot(),
    outstandingAmount: result.outstandingAmount.toSnapshot(),
    items: result.items.map((item) => ({
      targetType: item.targetType,
      targetId: item.targetId,
      name: item.name,
      sku: item.sku,
      quantity: item.quantity.toString(),
      selectedPriceTier: item.selectedPriceTier,
      baseUnitPrice: item.baseUnitPrice.toSnapshot(),
      manualDiscountPerUnit: item.manualDiscountPerUnit.toSnapshot(),
      finalUnitPrice: item.finalUnitPrice.toSnapshot(),
      lineTotal: item.lineTotal.toSnapshot(),
    })),
    payments: result.payments.map((payment) => ({
      method: payment.method,
      amount: payment.amount.toSnapshot(),
      externalReference: payment.externalReference,
    })),
    completedAt: result.completedAt.toISOString(),
  };
}

export async function completePhysicalSaleAction(
  selection: CatalogRequestSelection,
  _previous: PosCheckoutState,
  formData: FormData,
): Promise<PosCheckoutState> {
  let runtime: Awaited<ReturnType<typeof createSalesRequestRuntime>> | undefined;
  try {
    const verifiedSelection = validatedSelection(selection);
    const rawPayload = formData.get("payload");
    if (typeof rawPayload !== "string" || rawPayload.length === 0) throw new PosInputError("INVALID_STATE");
    let payload: unknown;
    try {
      payload = JSON.parse(rawPayload) as unknown;
    } catch {
      throw new PosInputError("INVALID_STATE");
    }
    const command = parseCommand(payload);
    const supabase = await createRequestSupabaseClient();
    runtime = await createSalesRequestRuntime(supabase, verifiedSelection);
    const result = await runtime.completePhysicalSale.execute(command);
    const success: PosCheckoutState = { status: "SUCCESS", result: mapResult(result) };
    try {
      revalidatePath("/pos");
    } catch {
      void 0;
    }
    return success;
  } catch (error) {
    return failure(error);
  } finally {
    try {
      await runtime?.close();
    } catch {
      void 0;
    }
  }
}
