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
type JsonRecord = { readonly [key: string]: JsonValue };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
function invalid(): never { throw Object.assign(new Error("Invalid input"), { code: "INVALID_INPUT" }); }
function text(value: unknown): string { return typeof value === "string" ? value.trim() : ""; }
function id(value: unknown): string { const result = text(value); if (!uuid.test(result)) invalid(); return result; }
function quantity(value: unknown): bigint { const result = wholeQuantity(text(value)); if (result === null || result > BigInt("9223372036854775807")) invalid(); return result; }
function object(value: unknown): JsonRecord { if (!value || typeof value !== "object" || Array.isArray(value)) invalid(); return value as JsonRecord; }

type SalesRequestRuntime = Awaited<ReturnType<typeof createSalesRequestRuntime>>;

export async function returnWorkflowAction(selection: CatalogRequestSelection, operation: ReturnOperation, _previous: ReturnMutationState, form: FormData): Promise<ReturnMutationState> {
  let runtime: SalesRequestRuntime | undefined;
  let success: ReturnMutationState | undefined;
  try {
    const parsed = parseCatalogSelection({ businessId: selection.businessId, locationId: selection.locationId });
    if (!parsed.ok) invalid();
    const raw = form.get("payload");
    if (typeof raw !== "string" || raw.length > 30_000) invalid();
    const input = object(JSON.parse(raw));
    const idempotencyKey = text(input.idempotencyKey);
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

async function executeOperation(operation: ReturnOperation, runtime: SalesRequestRuntime, input: JsonRecord, idempotencyKey: string): Promise<string | undefined> {
  if (operation === "create") return executeCreateReturn(runtime, input, idempotencyKey);
  if (operation === "receive") { await executeReceiveReturn(runtime, input, idempotencyKey); return undefined; }
  if (operation === "inspect") { await executeInspectReturn(runtime, input, idempotencyKey); return undefined; }
  if (operation === "requestRefund") { await executeRequestRefund(runtime, input, idempotencyKey); return undefined; }
  if (operation === "approveRefund") { await executeApproveRefund(runtime, input, idempotencyKey); return undefined; }
  if (operation === "rejectRefund") { await executeRejectRefund(runtime, input, idempotencyKey); return undefined; }
  invalid();
}

async function executeCreateReturn(runtime: SalesRequestRuntime, input: JsonRecord, idempotencyKey: string): Promise<string> {
  const reason = text(input.reason);
  if (!reason || reason.length > 1000 || !Array.isArray(input.items) || input.items.length === 0 || input.items.length > 100) invalid();
  const items = input.items.map((candidate: JsonValue) => { const item = object(candidate); const units = quantity(item.quantity); if (units <= BigInt(0)) invalid(); return { orderItemId: asOrderItemId(id(item.orderItemId)), quantity: units }; });
  const result = await runtime.createReturn.execute({ orderId: asOrderId(id(input.orderId)), items, reason, idempotencyKey });
  return result.returnId;
}

async function executeReceiveReturn(runtime: SalesRequestRuntime, input: JsonRecord, idempotencyKey: string): Promise<void> {
  await runtime.receiveReturn.execute({ returnId: id(input.returnId), returnItemId: id(input.returnItemId), idempotencyKey });
}

async function executeInspectReturn(runtime: SalesRequestRuntime, input: JsonRecord, idempotencyKey: string): Promise<void> {
  const inspectionNote = text(input.inspectionNote);
  if (inspectionNote.length > 1000 || input.confirmed !== true) invalid();
  await runtime.inspectReturn.execute({ returnId: id(input.returnId), returnItemId: id(input.returnItemId), sellableQuantity: quantity(input.sellableQuantity), unsellableQuantity: quantity(input.unsellableQuantity), inspectionNote: inspectionNote || null, idempotencyKey });
}

async function executeRequestRefund(runtime: SalesRequestRuntime, input: JsonRecord, idempotencyKey: string): Promise<void> {
  const amount = quantity(input.amount);
  const reason = text(input.reason);
  if (amount <= BigInt(0) || !reason || reason.length > 1000) invalid();
  await runtime.requestRefund.execute({ orderId: asOrderId(id(input.orderId)), amount: Money.fromMinorUnits(amount, "PHP"), reason, returnId: input.returnId ? id(input.returnId) : null, returnItemId: input.returnItemId ? id(input.returnItemId) : null, idempotencyKey });
}

async function executeApproveRefund(runtime: SalesRequestRuntime, input: JsonRecord, idempotencyKey: string): Promise<void> {
  if (input.moneyReturnedConfirmed !== true) invalid();
  await runtime.approveRefund.execute({ refundRequestId: id(input.refundRequestId), idempotencyKey });
}

async function executeRejectRefund(runtime: SalesRequestRuntime, input: JsonRecord, idempotencyKey: string): Promise<void> {
  await runtime.rejectRefund.execute({ refundRequestId: id(input.refundRequestId), idempotencyKey });
}

function successMessage(operation: ReturnOperation): string {
  if (operation === "requestRefund") return "Refund request recorded. No money has been refunded by this request.";
  if (operation === "approveRefund") return "Refund approved and recorded. Original Payments and outstanding balance are retained.";
  if (operation === "inspect") return "Inspection recorded with its audited inventory effect.";
  return "Return workflow updated.";
}
