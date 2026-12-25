"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { createSalesRequestRuntime, asOrderId, asOrderItemId } from "../../modules/sales";
import type { CatalogRequestSelection } from "../../modules/catalog";
import { Money } from "../../shared/primitives/money";
import { createRequestSupabaseClient } from "../server/supabase";
import { parseCatalogSelection } from "../server/catalog-selection";
import { returnErrorMessage, wholeQuantity } from "../presentation/returns/returns-presentation";
import type { ReturnMutationState, ReturnOperation } from "../presentation/returns/returns-view-model";

type JsonValue = string | number | boolean | null | readonly JsonValue[] | { readonly [key: string]: JsonValue };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
function invalid(): never { throw Object.assign(new Error("Invalid input"), { code: "INVALID_INPUT" }); }
function text(value: JsonValue | undefined): string { return typeof value === "string" ? value.trim() : ""; }
function id(value: JsonValue | undefined): string { const result = text(value); if (!uuid.test(result)) invalid(); return result; }
function quantity(value: JsonValue | undefined): bigint { const result = wholeQuantity(text(value)); if (result === null || result > BigInt("9223372036854775807")) invalid(); return result; }
function prop(value: JsonValue | undefined, key: string): JsonValue | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid();
  const desc = Object.getOwnPropertyDescriptor(value, key);
  return desc && "value" in desc ? desc.value : undefined;
}

type SalesRequestRuntime = Awaited<ReturnType<typeof createSalesRequestRuntime>>;

export async function returnWorkflowAction(selection: CatalogRequestSelection, operation: ReturnOperation, _previous: ReturnMutationState, form: FormData): Promise<ReturnMutationState> {
  let runtime: SalesRequestRuntime | undefined;
  let success: ReturnMutationState | undefined;
  try {
    const parsed = parseCatalogSelection({ businessId: selection.businessId, locationId: selection.locationId });
    if (!parsed.ok) invalid();
    const raw = form.get("payload");
    if (typeof raw !== "string" || raw.length > 30_000) invalid();
    const input: JsonValue = JSON.parse(raw);
    const idempotencyKey = text(prop(input, "idempotencyKey"));
    if (!idempotencyKey || idempotencyKey.length > 200) invalid();
    runtime = await createSalesRequestRuntime(await createRequestSupabaseClient(), parsed.selection);
    const returnId = await executeOperation(operation, runtime, input, idempotencyKey);
    success = { status: "SUCCESS", returnId, message: successMessage(operation) };
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error && typeof error.code === "string" ? error.code : "PERSISTENCE_FAILED";
    return { status: "ERROR", code, message: returnErrorMessage(code) };
  } finally { await runtime?.close(); }
  try { revalidatePath("/returns", "layout"); revalidatePath("/orders", "layout"); } catch { void 0; }
  if (success?.status === "SUCCESS" && success.returnId) {
    redirect(`/returns/${encodeURIComponent(success.returnId)}?businessId=${encodeURIComponent(selection.businessId)}&locationId=${encodeURIComponent(selection.locationId)}`);
  }
  return success ?? { status: "ERROR", code: "PERSISTENCE_FAILED", message: returnErrorMessage("PERSISTENCE_FAILED") };
}

async function executeOperation(operation: ReturnOperation, runtime: SalesRequestRuntime, input: JsonValue, idempotencyKey: string): Promise<string | undefined> {
  if (operation === "create") return executeCreateReturn(runtime, input, idempotencyKey);
  if (operation === "receive") { await executeReceiveReturn(runtime, input, idempotencyKey); return undefined; }
  if (operation === "inspect") { await executeInspectReturn(runtime, input, idempotencyKey); return undefined; }
  if (operation === "requestRefund") { await executeRequestRefund(runtime, input, idempotencyKey); return undefined; }
  if (operation === "approveRefund") { await executeApproveRefund(runtime, input, idempotencyKey); return undefined; }
  if (operation === "rejectRefund") { await executeRejectRefund(runtime, input, idempotencyKey); return undefined; }
  invalid();
}

async function executeCreateReturn(runtime: SalesRequestRuntime, input: JsonValue, idempotencyKey: string): Promise<string> {
  const reason = text(prop(input, "reason"));
  const rawItems = prop(input, "items");
  if (!reason || reason.length > 1000 || !Array.isArray(rawItems) || rawItems.length === 0 || rawItems.length > 100) invalid();
  const items = rawItems.map((candidate: JsonValue) => { const units = quantity(prop(candidate, "quantity")); if (units <= BigInt(0)) invalid(); return { orderItemId: asOrderItemId(id(prop(candidate, "orderItemId"))), quantity: units }; });
  const result = await runtime.createReturn.execute({ orderId: asOrderId(id(prop(input, "orderId"))), items, reason, idempotencyKey });
  return result.returnId;
}

async function executeReceiveReturn(runtime: SalesRequestRuntime, input: JsonValue, idempotencyKey: string): Promise<void> {
  await runtime.receiveReturn.execute({ returnId: id(prop(input, "returnId")), returnItemId: id(prop(input, "returnItemId")), idempotencyKey });
}

async function executeInspectReturn(runtime: SalesRequestRuntime, input: JsonValue, idempotencyKey: string): Promise<void> {
  const inspectionNote = text(prop(input, "inspectionNote"));
  if (inspectionNote.length > 1000 || prop(input, "confirmed") !== true) invalid();
  await runtime.inspectReturn.execute({ returnId: id(prop(input, "returnId")), returnItemId: id(prop(input, "returnItemId")), sellableQuantity: quantity(prop(input, "sellableQuantity")), unsellableQuantity: quantity(prop(input, "unsellableQuantity")), inspectionNote: inspectionNote || null, idempotencyKey });
}

async function executeRequestRefund(runtime: SalesRequestRuntime, input: JsonValue, idempotencyKey: string): Promise<void> {
  const amount = quantity(prop(input, "amount"));
  const reason = text(prop(input, "reason"));
  if (amount <= BigInt(0) || !reason || reason.length > 1000) invalid();
  const linkedReturnId = prop(input, "returnId");
  const linkedReturnItemId = prop(input, "returnItemId");
  await runtime.requestRefund.execute({ orderId: asOrderId(id(prop(input, "orderId"))), amount: Money.fromMinorUnits(amount, "PHP"), reason, returnId: linkedReturnId ? id(linkedReturnId) : null, returnItemId: linkedReturnItemId ? id(linkedReturnItemId) : null, idempotencyKey });
}

async function executeApproveRefund(runtime: SalesRequestRuntime, input: JsonValue, idempotencyKey: string): Promise<void> {
  if (prop(input, "moneyReturnedConfirmed") !== true) invalid();
  await runtime.approveRefund.execute({ refundRequestId: id(prop(input, "refundRequestId")), idempotencyKey });
}

async function executeRejectRefund(runtime: SalesRequestRuntime, input: JsonValue, idempotencyKey: string): Promise<void> {
  await runtime.rejectRefund.execute({ refundRequestId: id(prop(input, "refundRequestId")), idempotencyKey });
}

function successMessage(operation: ReturnOperation): string {
  if (operation === "requestRefund") return "Refund request recorded. No money has been refunded by this request.";
  if (operation === "approveRefund") return "Refund approved and recorded. Original Payments and outstanding balance are retained.";
  if (operation === "inspect") return "Inspection recorded with its audited inventory effect.";
  return "Return workflow updated.";
}
