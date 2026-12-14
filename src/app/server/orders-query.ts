import "server-only";

import {
  createSalesRequestRuntime,
  DEFAULT_ORDER_PAGE_SIZE,
  type OrderQueryFilters,
  type OrderQueryRequest,
} from "../../modules/sales";
import type { CatalogRequestSelection } from "../../modules/catalog";
import { asOrderId } from "../../modules/sales";
import { Capability, hasCapability, type RequestBoundSupabaseClient } from "../../modules/organization";
import type {
  OrderChannel,
  OrderFulfillmentStatus,
  OrderPaymentStatus,
  OrderPaymentTerms,
} from "../presentation/orders/orders-view-model";
import {
  createOrderDetailViewModel,
  createOrdersWorkspaceViewModel,
} from "../presentation/orders/orders-view-model-adapter";
import { actorViewModel } from "../presentation/orders/orders-presentation";
import type {
  OrderDetailViewModel,
  OrdersFilterViewModel,
  OrdersWorkspaceViewModel,
} from "../presentation/orders/orders-view-model";

type QueryValue = string | readonly string[] | undefined;

interface OrdersQueryParams {
  readonly search?: QueryValue;
  readonly channel?: QueryValue;
  readonly fulfillmentStatus?: QueryValue;
  readonly paymentStatus?: QueryValue;
  readonly paymentTerms?: QueryValue;
  readonly fromDate?: QueryValue;
  readonly toDate?: QueryValue;
  readonly page?: QueryValue;
}

export type ParsedOrdersQuery =
  | { readonly ok: true; readonly request: Omit<OrderQueryRequest, "businessId" | "locationId">; readonly filters: OrdersFilterViewModel }
  | { readonly ok: false };

function first(value: QueryValue): string {
  return (typeof value === "string" ? value : value?.[0] ?? "").trim();
}

function enumValue<T extends string>(value: string, allowed: readonly T[]): T | undefined | null {
  if (!value || value === "ALL") return undefined;
  return allowed.includes(value as T) ? value as T : null;
}

function dateValue(value: string, endOfDay = false): Date | undefined | null {
  if (!value) return undefined;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const [year, month, day] = value.split("-").map(Number);
  const result = new Date(`${value}T${endOfDay ? "23:59:59.999" : "00:00:00.000"}Z`);
  if (Number.isNaN(result.valueOf())) return null;
  return result.getUTCFullYear() === year
    && result.getUTCMonth() + 1 === month
    && result.getUTCDate() === day
    ? result
    : null;
}

function pageValue(value: string): number | null {
  if (!value) return 1;
  if (!/^\d+$/.test(value)) return null;
  const page = Number(value);
  return Number.isSafeInteger(page) && page > 0 ? page : null;
}

export function parseOrdersQuery(values: OrdersQueryParams): ParsedOrdersQuery {
  const search = first(values.search);
  if (search.length > 100) return { ok: false };
  const channel = enumValue(first(values.channel), ["PHYSICAL_STORE", "WHOLESALE", "SHOPEE", "LAZADA", "TIKTOK_SHOP"] as const);
  const fulfillmentStatus = enumValue(first(values.fulfillmentStatus), ["RESERVED", "FULFILLED", "CANCELLED"] as const);
  const paymentStatus = enumValue(first(values.paymentStatus), ["UNPAID", "PARTIALLY_PAID", "PAID"] as const);
  const paymentTerms = enumValue(first(values.paymentTerms), ["PAY_NOW", "COD", "CREDIT_AR"] as const);
  if (channel === null || fulfillmentStatus === null || paymentStatus === null || paymentTerms === null) return { ok: false };
  const fromDate = dateValue(first(values.fromDate));
  const toDate = dateValue(first(values.toDate), true);
  const page = pageValue(first(values.page));
  if (fromDate === null || toDate === null || page === null || (fromDate && toDate && fromDate > toDate)) return { ok: false };
  return {
    ok: true,
    request: {
      page,
      pageSize: DEFAULT_ORDER_PAGE_SIZE,
      filters: {
        search: search || undefined,
        channel: channel as OrderChannel | undefined,
        fulfillmentStatus: fulfillmentStatus as OrderFulfillmentStatus | undefined,
        paymentStatus: paymentStatus as OrderPaymentStatus | undefined,
        paymentTerms: paymentTerms as OrderPaymentTerms | undefined,
        fromDate: fromDate ?? undefined,
        toDate: toDate ?? undefined,
      },
    },
    filters: {
      search,
      channel: channel ?? "ALL",
      fulfillmentStatus: fulfillmentStatus ?? "ALL",
      paymentStatus: paymentStatus ?? "ALL",
      paymentTerms: paymentTerms ?? "ALL",
      fromDate: first(values.fromDate),
      toDate: first(values.toDate),
    },
  };
}

export async function loadOrdersWorkspaceViewModel(input: {
  readonly supabase: RequestBoundSupabaseClient;
  readonly selection: CatalogRequestSelection;
  readonly actorDisplayName: string;
  readonly request: Omit<OrderQueryRequest, "businessId" | "locationId">;
  readonly filters: OrdersFilterViewModel;
}): Promise<OrdersWorkspaceViewModel> {
  let runtime: Awaited<ReturnType<typeof createSalesRequestRuntime>> | undefined;
  try {
    runtime = await createSalesRequestRuntime(input.supabase, input.selection);
    const context = await runtime.getExecutionContext();
    const page = await runtime.orders.listOrders({
      ...input.request,
      businessId: context.businessId,
      locationId: context.locationId,
    });
    return createOrdersWorkspaceViewModel({
      context,
      actorDisplayName: input.actorDisplayName,
      page,
      filters: input.filters,
    });
  } finally {
    await runtime?.close();
  }
}

export async function loadOrderDetailViewModel(input: {
  readonly supabase: RequestBoundSupabaseClient;
  readonly selection: CatalogRequestSelection;
  readonly actorDisplayName: string;
  readonly orderId: string;
}): Promise<{ readonly viewModel: OrderDetailViewModel; readonly actor: ReturnType<typeof actorViewModel>; readonly canManageWholesale: boolean }> {
  let runtime: Awaited<ReturnType<typeof createSalesRequestRuntime>> | undefined;
  try {
    runtime = await createSalesRequestRuntime(input.supabase, input.selection);
    const context = await runtime.getExecutionContext();
    const order = await runtime.orders.getOrderDetail({
      businessId: context.businessId,
      locationId: context.locationId,
      orderId: asOrderId(input.orderId),
    });
    const refundSummary = await runtime.returns.getOrderReturnable({
      businessId: context.businessId,
      locationId: context.locationId,
      orderId: input.orderId,
    });
    return {
      viewModel: {
        ...createOrderDetailViewModel({ context, actorDisplayName: input.actorDisplayName, order }),
        refundSummary,
        returnableItems: refundSummary.items,
        refundRequests: refundSummary.refundRequests,
      },
      actor: actorViewModel(
        context,
        input.actorDisplayName,
        hasCapability(context.role, Capability.MANAGE_WHOLESALE),
      ),
      canManageWholesale: hasCapability(context.role, Capability.MANAGE_WHOLESALE),
    };
  } finally {
    await runtime?.close();
  }
}
