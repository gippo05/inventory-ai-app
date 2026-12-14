import "server-only";
import { createSalesRequestRuntime, RETURN_ITEM_STATES, type ReturnItemState } from "../../modules/sales";
import { Capability, hasCapability } from "../../modules/organization";
import { parseCatalogSelection } from "./catalog-selection";
import { createRequestSupabaseClient } from "./supabase";
import { actorViewModel } from "../presentation/orders/orders-presentation";
import type { ReturnActions, ReturnOperation, ReturnsViewModel } from "../presentation/returns/returns-view-model";
import { returnWorkflowAction } from "../actions/returns-actions";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
type QueryValue = string | string[] | undefined;

function first(value: QueryValue): string {
  return (typeof value === "string" ? value : value?.[0] ?? "").trim();
}

function queryPage(value: QueryValue): number {
  const raw = first(value);
  if (!raw) return 1;
  if (!/^\d+$/.test(raw)) throw Object.assign(new Error("Invalid Return page"), { code: "INVALID_FILTER" });
  const page = Number(raw);
  if (!Number.isSafeInteger(page) || page < 1) throw Object.assign(new Error("Invalid Return page"), { code: "INVALID_FILTER" });
  return page;
}

function queryState(value: QueryValue): ReturnItemState | undefined {
  const raw = first(value);
  if (!raw || raw === "ALL") return undefined;
  if (!(RETURN_ITEM_STATES as readonly string[]).includes(raw)) {
    throw Object.assign(new Error("Invalid Return state"), { code: "INVALID_FILTER" });
  }
  return raw as ReturnItemState;
}

function querySearch(value: QueryValue): string {
  const search = first(value);
  if (search.length > 100) throw Object.assign(new Error("Invalid Return search"), { code: "INVALID_FILTER" });
  return search;
}

function queryId(value: string | undefined): string | undefined {
  if (!value) return undefined;
  if (!UUID_PATTERN.test(value)) throw Object.assign(new Error("Invalid Return reference"), { code: "NOT_FOUND" });
  return value;
}

export async function loadReturns(query: Record<string, string | string[] | undefined>, returnId?: string): Promise<{ model: ReturnsViewModel; actions: ReturnActions }> {
  const selection = parseCatalogSelection(query);
  if (!selection.ok) throw new Error("A valid Business and Location selection is required.");
  const supabase = await createRequestSupabaseClient();
  const auth = await supabase.auth.getUser();
  if (auth.error || !auth.data.user) throw new Error("Sign in with an active Business membership to view Returns.");
  const runtime = await createSalesRequestRuntime(supabase, selection.selection);
  try {
    const context = await runtime.getExecutionContext();
    const scope = { businessId: context.businessId, locationId: context.locationId };
    const state = queryState(query.state);
    const page = queryPage(query.page);
    const search = querySearch(query.search);
    const orderId = queryId(typeof query.orderId === "string" ? query.orderId : undefined);
    const safeReturnId = queryId(returnId);
    const userName = auth.data.user.user_metadata?.full_name;
    const actor = actorViewModel(context, typeof userName === "string" ? userName : auth.data.user.email?.split("@")[0] ?? "Signed-in user", false);
    const model: ReturnsViewModel = {
      actor, selection: scope,
      canRecord: hasCapability(context.role, Capability.RECORD_RETURNS),
      canInspect: hasCapability(context.role, Capability.MANAGE_RETURNS),
      canRequestRefund: hasCapability(context.role, Capability.REQUEST_REFUNDS),
      canApproveRefund: hasCapability(context.role, Capability.APPROVE_REFUNDS),
      ...(safeReturnId ? { detail: await runtime.returns.getDetail({ ...scope, returnId: safeReturnId }) } : orderId ? { order: await runtime.returns.getOrderReturnable({ ...scope, orderId }) } : { list: await runtime.returns.list({ ...scope, state, search, page }) }),
    };
    const operations: ReturnOperation[] = ["create", "receive", "inspect", "requestRefund", "approveRefund", "rejectRefund"];
    const actions = Object.fromEntries(operations.map((operation) => [operation, returnWorkflowAction.bind(null, selection.selection, operation)])) as unknown as ReturnActions;
    return { model, actions };
  } finally { await runtime.close(); }
}
