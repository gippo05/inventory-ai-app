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

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function invalid(): never { throw Object.assign(new Error("Invalid input"), { code: "INVALID_INPUT" }); }
function text(value: unknown): string { return typeof value === "string" ? value.trim() : ""; }
function id(value: unknown): string { const result = text(value); if (!uuid.test(result)) invalid(); return result; }
function quantity(value: unknown): bigint { const result = wholeQuantity(text(value)); if (result === null || result > BigInt("9223372036854775807")) invalid(); return result; }
function object(value: unknown): Record<string, unknown> { if (!value || typeof value !== "object" || Array.isArray(value)) invalid(); return value as Record<string, unknown>; }

export async function returnWorkflowAction(selection: CatalogRequestSelection, operation: ReturnOperation, _previous: ReturnMutationState, form: FormData): Promise<ReturnMutationState> {
  let runtime: Awaited<ReturnType<typeof createSalesRequestRuntime>> | undefined;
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
    let returnId: string | undefined;
    if (operation === "create") {
      const reason = text(input.reason);
      if (!reason || reason.length > 1000 || !Array.isArray(input.items) || !input.items.length || input.items.length > 100) invalid();
      const items = input.items.map((candidate) => { const item = object(candidate); const units = quantity(item.quantity); if (units <= BigInt(0)) invalid(); return { orderItemId: asOrderItemId(id(item.orderItemId)), quantity: units }; });
      const result = await runtime.createReturn.execute({ orderId: asOrderId(id(input.orderId)), items, reason, idempotencyKey });
      returnId = result.returnId;
    } else if (operation === "receive") {
      await runtime.receiveReturn.execute({ returnId: id(input.returnId), returnItemId: id(input.returnItemId), idempotencyKey });
    } else if (operation === "inspect") {
      const inspectionNote = text(input.inspectionNote);
      if (inspectionNote.length > 1000 || input.confirmed !== true) invalid();
      await runtime.inspectReturn.execute({ returnId: id(input.returnId), returnItemId: id(input.returnItemId), sellableQuantity: quantity(input.sellableQuantity), unsellableQuantity: quantity(input.unsellableQuantity), inspectionNote: inspectionNote || null, idempotencyKey });
    } else if (operation === "requestRefund") {
      const amount = quantity(input.amount);
      const reason = text(input.reason);
      if (amount <= BigInt(0) || !reason || reason.length > 1000) invalid();
      await runtime.requestRefund.execute({ orderId: asOrderId(id(input.orderId)), amount: Money.fromMinorUnits(amount, "PHP"), reason, returnId: input.returnId ? id(input.returnId) : null, returnItemId: input.returnItemId ? id(input.returnItemId) : null, idempotencyKey });
    } else if (operation === "approveRefund") {
      if (input.moneyReturnedConfirmed !== true) invalid();
      await runtime.approveRefund.execute({ refundRequestId: id(input.refundRequestId), idempotencyKey });
    } else if (operation === "rejectRefund") {
      await runtime.rejectRefund.execute({ refundRequestId: id(input.refundRequestId), idempotencyKey });
    } else invalid();
    success = { status: "SUCCESS", returnId, message: operation === "requestRefund" ? "Refund request recorded. No money has been refunded by this request." : operation === "approveRefund" ? "Refund approved and recorded. Original Payments and outstanding balance are retained." : operation === "inspect" ? "Inspection recorded with its audited inventory effect." : "Return workflow updated." };
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error && typeof error.code === "string" ? error.code : "PERSISTENCE_FAILED";
    return { status: "ERROR", code, message: returnErrorMessage(code) };
  } finally { await runtime?.close(); }
  try { revalidatePath("/returns", "layout"); revalidatePath("/orders", "layout"); } catch { /* Cache invalidation is best-effort after commit. */ }
  if (success?.status === "SUCCESS" && success.returnId) {
    redirect(`/returns/${encodeURIComponent(success.returnId)}?businessId=${encodeURIComponent(selection.businessId)}&locationId=${encodeURIComponent(selection.locationId)}`);
  }
  return success ?? { status: "ERROR", code: "PERSISTENCE_FAILED", message: returnErrorMessage("PERSISTENCE_FAILED") };
}
