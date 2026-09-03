import { OrderQueryError } from "../../../modules/sales";
import {
  cancelWholesaleOrderAction,
  fulfillWholesaleOrderAction,
  recordOrderPaymentAction,
} from "../../actions/orders-actions";
import {
  OrderDetailWorkspace,
  createOrderDetailErrorViewModel,
  orderQueryErrorMessage,
} from "../../presentation/orders";
import { loadOrderDetailViewModel } from "../../server/orders-query";
import { parseCatalogSelection } from "../../server/catalog-selection";
import { createRequestSupabaseClient } from "../../server/supabase";
import type { OrdersActorViewModel } from "../../presentation/orders";

export const dynamic = "force-dynamic";

type PageSearchParams = Record<string, string | string[] | undefined>;

function displayName(user: {
  readonly email?: string;
  readonly user_metadata?: { readonly full_name?: unknown; readonly name?: unknown };
}): string {
  const candidate = user.user_metadata?.full_name ?? user.user_metadata?.name;
  if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
  return user.email?.split("@")[0]?.trim() || "Signed-in user";
}

const fallbackActor: OrdersActorViewModel = { displayName: "Signed-in user", roleLabel: "Cashier", initials: "U", canManageWholesale: false, canViewCost: false };

export default async function OrderDetailPage({
  params,
  searchParams,
}: {
  readonly params: Promise<{ readonly orderId: string }>;
  readonly searchParams: Promise<PageSearchParams>;
}) {
  const [routeParams, queryParams] = await Promise.all([params, searchParams]);
  const selection = parseCatalogSelection(queryParams);
  if (!selection.ok) return <OrderDetailWorkspace order={createOrderDetailErrorViewModel("A valid Business and Location selection is required. The server will verify both against your active membership.")} actor={fallbackActor} errorMessage="A valid Business and Location selection is required. The server will verify both against your active membership." />;
  try {
    const supabase = await createRequestSupabaseClient();
    const auth = await supabase.auth.getUser();
    if (auth.error || !auth.data.user) return <OrderDetailWorkspace order={createOrderDetailErrorViewModel("Sign in with an active Business membership to view Order detail.")} actor={fallbackActor} errorMessage="Sign in with an active Business membership to view Order detail." />;
    const loaded = await loadOrderDetailViewModel({ supabase, selection: selection.selection, actorDisplayName: displayName(auth.data.user), orderId: routeParams.orderId });
    const actions = loaded.canManageWholesale ? {
      fulfillWholesale: fulfillWholesaleOrderAction.bind(null, selection.selection),
      cancelWholesale: cancelWholesaleOrderAction.bind(null, selection.selection),
      recordOrderPayment: recordOrderPaymentAction.bind(null, selection.selection),
    } : undefined;
    return <OrderDetailWorkspace order={loaded.viewModel} actor={loaded.actor} actions={actions} />;
  } catch (error) {
    const code = error instanceof OrderQueryError ? error.code : "PERSISTENCE_FAILED";
    return <OrderDetailWorkspace order={createOrderDetailErrorViewModel(orderQueryErrorMessage(code))} actor={fallbackActor} errorMessage={orderQueryErrorMessage(code)} />;
  }
}
